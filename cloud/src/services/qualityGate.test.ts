import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  videoProject: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
  scene: { update: vi.fn(), create: vi.fn() },
}));
const transaction = vi.hoisted(() => (fn: (tx: unknown) => unknown) => fn(db));
vi.mock("@/lib/prisma", () => ({ prisma: { ...db, $transaction: transaction } }));

import type { GeminiClient } from "./gemini";
import { precheckProject, qualityGateApplies, reviewRenderedProject, ruleProblems, sceneTimeline, scenesToPrecheck, splitNarration } from "./qualityGate";

const scene = (i: number, extra: object = {}) => ({
  id: `s${i}`,
  sceneIndex: i,
  locked: false,
  narrationText: `line ${i}`,
  imageUrl: `https://img/${i}.jpg`,
  videoClipUrl: `https://v/${i}.mp4`,
  clipKey: `pexels:${i}`,
  plan: {},
  durationSeconds: 3,
  ...extra,
});

/** A fake Gemini that answers every call with `answer`. */
const gemini = (answer: unknown) => ({ models: { generateContent: vi.fn(async () => ({ text: JSON.stringify(answer) })) } }) as unknown as GeminiClient;

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
});

describe("rules before render", () => {
  it("flags a picture instead of a clip and a clip used twice", () => {
    const problems = ruleProblems([scene(0), scene(1, { videoClipUrl: null }), scene(2, { clipKey: "pexels:0" })]);
    expect(problems).toEqual([
      { sceneId: "s1", reason: "a still picture, not a video clip" },
      { sceneId: "s2", reason: "the same clip as scene 1" },
    ]);
  });

  it("only re-checks scenes whose clip changed since the last check", () => {
    const list = [scene(0, { plan: { prechecked: "https://v/0.mp4" } }), scene(1, { plan: { prechecked: "https://v/old.mp4" } })];
    expect(scenesToPrecheck(list).map((s) => s.id)).toEqual(["s1"]);
  });

  it("only gates autopilot videos below the minimum score", () => {
    expect(qualityGateApplies({ autopilot: true, qualityScore: null })).toBe(true);
    expect(qualityGateApplies({ autopilot: true, qualityScore: 80 })).toBe(false);
    expect(qualityGateApplies({ autopilot: false, qualityScore: null })).toBe(false);
    vi.stubEnv("QUALITY_GATE", "off");
    expect(qualityGateApplies({ autopilot: true, qualityScore: null })).toBe(false);
  });

  it("throws out clips Gemini says don't fit, approves the rest, and reopens the video", async () => {
    db.videoProject.findUnique.mockResolvedValue({ id: "p1", topic: "Chases", title: null, scenes: [scene(0), scene(1)] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(3000), { status: 200, headers: { "content-type": "image/jpeg" } })));
    const client = gemini({ scenes: [{ index: 0, fit: 85, reason: "good" }, { index: 1, fit: 20, reason: "a beach, not a police car" }] });
    const result = await precheckProject("p1", { client });
    expect(result).toEqual({ approved: 1, replaced: [{ sceneIndex: 1, reason: expect.stringContaining("a beach") }] });
    const updates = db.scene.update.mock.calls.map((c) => c[0]);
    expect(updates.find((u) => u.where.id === "s0").data.plan).toMatchObject({ prechecked: "https://v/0.mp4" });
    expect(updates.find((u) => u.where.id === "s1").data).toMatchObject({ videoClipUrl: null, imageUrl: null, plan: { rejected: ["pexels:1"] } });
    expect(db.videoProject.updateMany).toHaveBeenCalledWith({ where: { id: "p1", status: "ASSETS_READY" }, data: { status: "SCRIPTED" } });
  });
});

describe("review after render", () => {
  const project = (extra: object = {}) => ({ id: "p1", topic: "Chases", title: "Chases", renderedVideoUrl: "https://cdn/r.mp4", qualityRounds: 0, channel: { brandFrame: false }, scenes: [scene(0), scene(1), scene(2)], ...extra });
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(5000), { status: 200, headers: { "content-type": "video/mp4" } })));
  });

  it("lists where each scene plays, so Gemini can name the bad ones", () => {
    expect(sceneTimeline([scene(0), scene(1)], false)).toEqual(['Scene 0 (0:00-0:03): "line 0"', 'Scene 1 (0:03-0:06): "line 1"']);
  });

  it("passes a good video and records its score", async () => {
    db.videoProject.findUnique.mockResolvedValue(project());
    const r = await reviewRenderedProject("p1", { client: gemini({ score: 84, summary: "Clean.", problems: [], badScenes: [] }) });
    expect(r).toMatchObject({ passed: true, score: 84 });
    expect(db.videoProject.update.mock.calls[0][0].data).toMatchObject({ qualityScore: 84 });
  });

  it("sends the bad scenes back for new clips and renders again", async () => {
    db.videoProject.findUnique.mockResolvedValue(project());
    const r = await reviewRenderedProject("p1", { client: gemini({ score: 55, summary: "Two weak shots.", problems: ["unrelated beach"], badScenes: [{ index: 2, problem: "beach" }] }) });
    expect(r).toMatchObject({ passed: false, redo: [2], gaveUp: false });
    expect(db.scene.update.mock.calls[0][0]).toMatchObject({ where: { id: "s2" }, data: { videoClipUrl: null } });
    expect(db.videoProject.update.mock.calls.at(-1)![0].data).toMatchObject({ status: "SCRIPTED", qualityRounds: 1, renderedVideoUrl: null });
  });

  it("keeps a video that still fails after the last round for the operator, unpublished", async () => {
    db.videoProject.findUnique.mockResolvedValue(project({ qualityRounds: 3 }));
    const r = await reviewRenderedProject("p1", { client: gemini({ score: 40, summary: "Weak.", problems: [], badScenes: [{ index: 1, problem: "x" }] }) });
    expect(r).toMatchObject({ passed: false, gaveUp: true });
    expect(db.videoProject.update.mock.calls[0][0].data).toMatchObject({ qualityScore: 40, lastError: expect.stringContaining("Not published") });
    expect(db.scene.update).not.toHaveBeenCalled();
  });

  it("splits a line whose one clip drags over two clips, instead of only swapping the clip", async () => {
    const long = scene(1, { projectId: "p1", durationSeconds: 6, narrationText: "The cops in this game react in seconds, and they remember your car for days." });
    db.videoProject.findUnique.mockResolvedValue(project({ scenes: [scene(0), long, scene(2)] }));
    const r = await reviewRenderedProject("p1", { client: gemini({ score: 58, summary: "Slow middle.", problems: [], badScenes: [{ index: 1, problem: "one shot for too long", fix: "split" }] }) });
    expect(r).toMatchObject({ passed: false, redo: [1] });
    const updates = db.scene.update.mock.calls.map((c) => c[0]);
    expect(updates[0]).toMatchObject({ where: { id: "s2" }, data: { sceneIndex: 3 } });
    expect(updates[1]).toMatchObject({ where: { id: "s1" }, data: { narrationText: "The cops in this game react in seconds,", voiceAudioUrl: null, plan: { split: true } } });
    expect(db.scene.create.mock.calls[0][0].data).toMatchObject({ projectId: "p1", sceneIndex: 2, narrationText: "and they remember your car for days.", plan: { split: true, rejected: ["pexels:1"] } });
  });
});

describe("splitNarration", () => {
  it("cuts at a comma near the middle, else at the middle word, and leaves short lines alone", () => {
    expect(splitNarration("one two three four, five six seven eight")).toEqual(["one two three four,", "five six seven eight"]);
    expect(splitNarration("one two three four five six seven eight")).toEqual(["one two three four", "five six seven eight"]);
    expect(splitNarration("too short to split")).toBeNull();
  });
});
