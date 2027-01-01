import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  videoProject: { findUniqueOrThrow: vi.fn() },
  clipCreator: { findMany: vi.fn() },
  scene: { update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  workerHeartbeat: { findUnique: vi.fn(), upsert: vi.fn() },
  autopilotEvent: { findFirst: vi.fn(async () => null) },
}));
const research = vi.hoisted(() => ({ listChannelUploads: vi.fn(), searchCreativeCommons: vi.fn() }));
const dispatcher = vi.hoisted(() => ({ dispatchRepositoryEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./videoResearch", () => research);
vi.mock("./renderDispatcher", () => dispatcher);

import {
  chooseSources,
  footageEnabled,
  keywords,
  needsFootagePlan,
  normalizeMatches,
  nudgeFootageWorker,
  planFootage,
  topicScore,
  type FootageSource,
  type SceneForFootage,
} from "./footage";
import { FOOTAGE_WAIT_MS, footageCredits, footagePending, parseFootageSpec } from "./footageContract";

const NOW = new Date("2026-12-15T10:00:00Z");
const video = (id: string, title: string, durationSeconds: number, extra: object = {}) => ({
  id,
  title,
  channel: "Someone",
  channelId: "UCsomeone",
  publishedAt: null,
  durationSeconds,
  thumbnail: null,
  views: null,
  likes: null,
  comments: null,
  tags: [] as string[],
  description: "",
  ...extra,
});
const src = (id: string, title: string, seconds: number, license: "permission" | "cc-by" = "cc-by"): FootageSource => ({
  video: video(id, title, seconds),
  license,
  credit: `${id} owner`,
});
const scene = (i: number, durationSeconds = 4): SceneForFootage => ({ id: `s${i}`, sceneIndex: i, narrationText: `line ${i}`, visualPrompt: null, durationSeconds });
const reply = (scenes: object[]) => ({ text: JSON.stringify({ scenes }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("topic matching", () => {
  it("drops filler words", () => expect(keywords("The GTA 6 map: every secret in Leonida")).toEqual(["gta", "map", "secret", "leonida"]));
  it("counts shared words in title and tags", () => {
    expect(topicScore("GTA 6 map secrets", { title: "GTA 6 Map", tags: ["secrets"] })).toBe(3);
  });
});

describe("chooseSources", () => {
  it("prefers permitted creators, keeps three at most and puts the longest first", () => {
    const permitted = [src("aaaaaaaaaaa", "GTA 6 map tour", 600, "permission"), src("bbbbbbbbbbb", "Cooking pasta", 600, "permission")];
    const cc = [src("ccccccccccc", "GTA 6 map leak", 1200), src("ddddddddddd", "GTA map", 300), src("eeeeeeeeeee", "GTA 6 map again", 200)];
    const out = chooseSources(permitted, cc, "GTA 6 map");
    expect(out.map((s) => s.video.id)).toEqual(["ccccccccccc", "aaaaaaaaaaa", "ddddddddddd"]);
  });

  it("skips clips too short or too long to use", () => {
    expect(chooseSources([], [src("aaaaaaaaaaa", "GTA map", 20), src("bbbbbbbbbbb", "GTA map", 3 * 3600)], "GTA map")).toEqual([]);
  });

  it("returns nothing when no video is on the topic", () => {
    expect(chooseSources([], [src("aaaaaaaaaaa", "Cooking pasta", 600)], "GTA map")).toEqual([]);
  });
});

describe("normalizeMatches", () => {
  const sources = [src("aaaaaaaaaaa", "GTA map", 120), src("bbbbbbbbbbb", "GTA cars", 60, "permission")];

  it("turns Gemini's picks into specs sized to the scene", () => {
    const out = normalizeMatches({ scenes: [{ scene: 1, video: 1, start: 10, end: 40, focusX: 0.3, fit: 80 }] }, [scene(0, 4)], sources);
    expect(out).toEqual([{ sceneId: "s0", spec: { videoId: "aaaaaaaaaaa", start: 10, end: 14.5, focusX: 0.3, credit: "aaaaaaaaaaa owner", license: "cc-by" } }]);
  });

  it("drops poor fits, unknown scenes or videos, and overlapping sections", () => {
    const out = normalizeMatches(
      {
        scenes: [
          { scene: 1, video: 1, start: 10, end: 15, fit: 90 },
          { scene: 2, video: 1, start: 12, end: 17, fit: 70 }, // overlaps scene 1's section
          { scene: 3, video: 2, start: 5, end: 10, fit: 30 }, // poor fit
          { scene: 9, video: 1, start: 50, end: 55, fit: 99 }, // no such scene
          { scene: 3, video: 7, start: 5, end: 10, fit: 99 }, // no such video
        ],
      },
      [scene(0), scene(1), scene(2)],
      sources,
    );
    expect(out.map((m) => m.sceneId)).toEqual(["s0"]);
  });

  it("keeps a loose gameplay fit on game channels", () => {
    const raw = { scenes: [{ scene: 1, video: 1, start: 10, end: 15, fit: 35 }] };
    expect(normalizeMatches(raw, [scene(0)], sources)).toEqual([]);
    expect(normalizeMatches(raw, [scene(0)], sources, 30).map((m) => m.sceneId)).toEqual(["s0"]);
  });

  it("keeps sections inside the video", () => {
    const out = normalizeMatches({ scenes: [{ scene: 1, video: 2, start: 58, end: 70, fit: 80 }] }, [scene(0, 4)], sources);
    expect(out[0].spec).toMatchObject({ start: 58, end: 60, license: "permission" });
  });
});

describe("needsFootagePlan", () => {
  const empty = { locked: false, imageUrl: null, videoClipUrl: null, aiClipEngine: null };
  it("plans empty scenes once, and again only for scenes the quality check sent back", () => {
    expect(needsFootagePlan([empty])).toBe(true);
    expect(needsFootagePlan([{ ...empty, aiClipEngine: "FOOTAGE", aiClipStatus: "FAILED" }, { ...empty, aiClipEngine: "FOOTAGE", aiClipStatus: "QUEUED" }])).toBe(false);
    expect(needsFootagePlan([{ ...empty, aiClipEngine: "FOOTAGE", aiClipStatus: null }])).toBe(true);
    expect(needsFootagePlan([{ ...empty, aiClipEngine: "FLOW" }])).toBe(false);
    expect(needsFootagePlan([{ ...empty, imageUrl: "x" }])).toBe(false);
    expect(needsFootagePlan([])).toBe(false);
  });
});

describe("footageEnabled", () => {
  it("needs Gemini, and can be turned off", () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    expect(footageEnabled()).toBe(false);
    vi.stubEnv("GEMINI_API_KEY", "k");
    expect(footageEnabled()).toBe(true);
    vi.stubEnv("FOOTAGE_FIRST", "off");
    expect(footageEnabled()).toBe(false);
  });
});

describe("planFootage", () => {
  const project = (scenes: object[]) => ({
    topic: "GTA 6 map",
    title: null,
    channel: { id: "c1", youtubeChannelId: "UCours" },
    scenes,
  });
  const open = (i: number) => ({ ...scene(i), locked: false, imageUrl: null, videoClipUrl: null, aiClipEngine: null });

  it("queues matched scenes for the worker and leaves the rest to stock footage", async () => {
    db.videoProject.findUniqueOrThrow.mockResolvedValue(project([open(0), open(1)]));
    db.clipCreator.findMany.mockResolvedValue([{ name: "Gamer", url: "https://youtube.com/@gamer", youtubeChannelId: "UCgamer" }]);
    research.listChannelUploads.mockResolvedValue([video("aaaaaaaaaaa", "GTA 6 map full tour", 900)]);
    research.searchCreativeCommons.mockResolvedValue([video("ooooooooooo", "GTA 6 map", 300, { channelId: "UCours" })]);
    const generateContent = vi.fn(async () => reply([{ scene: 1, video: 1, start: 30, end: 35, fit: 85 }]));

    const plan = await planFootage("p1", NOW, { models: { generateContent } } as never);

    expect(plan).toMatchObject({ sources: 1, matched: 1, scenes: 2 });
    // Our own uploads are never treated as someone else's Creative Commons footage.
    const call = (generateContent.mock.calls[0] as unknown as [{ contents: Array<{ parts: Array<{ fileData?: { fileUri: string } }> }> }])[0];
    expect(JSON.stringify(call.contents)).toContain("https://www.youtube.com/watch?v=aaaaaaaaaaa");
    expect(JSON.stringify(call.contents)).not.toContain("ooooooooooo");
    const queued = db.scene.update.mock.calls[0][0];
    expect(queued).toMatchObject({ where: { id: "s0" }, data: { aiClipEngine: "FOOTAGE", aiClipStatus: "QUEUED" } });
    expect(parseFootageSpec(queued.data.aiClipPrompt)).toMatchObject({ videoId: "aaaaaaaaaaa", license: "permission", credit: "Gamer (https://youtube.com/@gamer)" });
    expect(db.scene.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1"] } }, data: expect.objectContaining({ aiClipEngine: "FOOTAGE", aiClipStatus: "FAILED" }) });
    expect(dispatcher.dispatchRepositoryEvent).toHaveBeenCalledWith("footage-video", {});
  });

  it("uses the gameplay the topic planner chose, and asks for a shot in every scene on a game channel", async () => {
    db.videoProject.findUniqueOrThrow.mockResolvedValue({ ...project([open(0)]), channel: { id: "c1", youtubeChannelId: "UCours", niche: "GTA 6" } });
    db.autopilotEvent.findFirst.mockResolvedValueOnce({
      message: JSON.stringify([{ license: "cc-by", credit: "Chosen (link)", video: { id: "ccccccccccc", title: "GTA 6 night drive", channel: "Chosen", channelId: "UCc", durationSeconds: 900, tags: [] } }]),
    } as never);
    db.clipCreator.findMany.mockResolvedValue([]);
    research.searchCreativeCommons.mockResolvedValue([]);
    const generateContent = vi.fn(async () => reply([{ scene: 1, video: 1, start: 30, end: 35, fit: 40 }]));

    const plan = await planFootage("p1", NOW, { models: { generateContent } } as never);

    expect(plan).toMatchObject({ sources: 1, matched: 1 });
    const call = (generateContent.mock.calls[0] as unknown as [{ contents: unknown; config: { systemInstruction: string } }])[0];
    expect(JSON.stringify(call.contents)).toContain("watch?v=ccccccccccc");
    expect(call.config.systemInstruction).toContain("give EVERY scene a section");
    expect(parseFootageSpec(db.scene.update.mock.calls[0][0].data.aiClipPrompt)).toMatchObject({ videoId: "ccccccccccc", credit: "Chosen (link)" });
  });

  it("marks every scene for stock footage when nothing on the topic may be used", async () => {
    db.videoProject.findUniqueOrThrow.mockResolvedValue(project([open(0)]));
    db.clipCreator.findMany.mockResolvedValue([]);
    research.searchCreativeCommons.mockResolvedValue([]);
    const plan = await planFootage("p1", NOW);
    expect(plan.matched).toBe(0);
    expect(db.scene.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ aiClipStatus: "FAILED" }) }));
    expect(dispatcher.dispatchRepositoryEvent).not.toHaveBeenCalled();
  });

  it("falls back to stock footage when Gemini fails", async () => {
    db.videoProject.findUniqueOrThrow.mockResolvedValue(project([open(0)]));
    db.clipCreator.findMany.mockResolvedValue([]);
    research.searchCreativeCommons.mockResolvedValue([video("aaaaaaaaaaa", "GTA 6 map", 300)]);
    const generateContent = vi.fn(async () => {
      throw new Error("video unavailable");
    });
    const plan = await planFootage("p1", NOW, { models: { generateContent } } as never);
    expect(plan.note).toContain("footage search failed");
    expect(db.scene.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ aiClipStatus: "FAILED" }) }));
  });
});

describe("nudgeFootageWorker", () => {
  it("restarts the worker for footage left waiting, at most every 20 minutes", async () => {
    db.scene.count.mockResolvedValue(2);
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    expect(await nudgeFootageWorker(NOW)).toBe(true);
    expect(dispatcher.dispatchRepositoryEvent).toHaveBeenCalledWith("footage-video", {});

    db.workerHeartbeat.findUnique.mockResolvedValue({ seenAt: new Date(NOW.getTime() - 5 * 60_000) });
    expect(await nudgeFootageWorker(NOW)).toBe(false);
    db.scene.count.mockResolvedValue(0);
    expect(await nudgeFootageWorker(NOW)).toBe(false);
  });
});

describe("local footage worker", () => {
  it("never starts GitHub when the worker runs on the operator's computer", async () => {
    vi.stubEnv("FOOTAGE_WORKER", "local");
    db.scene.count.mockResolvedValue(2);
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    expect(await nudgeFootageWorker(NOW)).toBe(false);
    expect(dispatcher.dispatchRepositoryEvent).not.toHaveBeenCalled();
  });
});

describe("footage contract", () => {
  const spec = { videoId: "aaaaaaaaaaa", start: 1, end: 5, focusX: 0.5, credit: "Gamer (https://youtube.com/@gamer)", license: "cc-by" };

  it("reads only valid specs", () => {
    expect(parseFootageSpec(JSON.stringify(spec))).toEqual(spec);
    expect(parseFootageSpec("not json")).toBeNull();
    expect(parseFootageSpec(JSON.stringify({ ...spec, videoId: "short" }))).toBeNull();
    expect(parseFootageSpec(null)).toBeNull();
  });

  it("credits delivered footage once per source video", () => {
    const done = { aiClipEngine: "FOOTAGE", aiClipStatus: null, aiClipPrompt: JSON.stringify(spec), videoClipUrl: "clip.mp4" };
    expect(footageCredits([done, done, { ...done, aiClipStatus: "FAILED" }, { ...done, videoClipUrl: null }])).toEqual([
      "Footage: Gamer (https://youtube.com/@gamer), https://youtu.be/aaaaaaaaaaa, licensed under Creative Commons Attribution (CC BY).",
    ]);
    expect(footageCredits([{ ...done, aiClipPrompt: JSON.stringify({ ...spec, license: "permission" }) }])[0]).toContain("used with the creator's permission");
  });

  it("waits longer when FOOTAGE_WAIT_HOURS says so", () => {
    vi.stubEnv("FOOTAGE_WAIT_HOURS", "48");
    const queued = { aiClipEngine: "FOOTAGE", aiClipStatus: "QUEUED", aiClipUpdatedAt: NOW };
    expect(footagePending(queued, NOW.getTime() + 47 * 3_600_000)).toBe(true);
    expect(footagePending(queued, NOW.getTime() + 49 * 3_600_000)).toBe(false);
    vi.unstubAllEnvs();
  });

  it("waits for queued footage for two hours only", () => {
    const queued = { aiClipEngine: "FOOTAGE", aiClipStatus: "QUEUED", aiClipUpdatedAt: NOW };
    expect(footagePending(queued, NOW.getTime() + 60_000)).toBe(true);
    expect(footagePending(queued, NOW.getTime() + FOOTAGE_WAIT_MS + 1)).toBe(false);
    expect(footagePending({ ...queued, aiClipStatus: "FAILED" }, NOW.getTime())).toBe(false);
  });
});
