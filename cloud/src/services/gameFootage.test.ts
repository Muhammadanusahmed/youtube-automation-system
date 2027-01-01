import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  clipCreator: { findMany: vi.fn() },
  autopilotEvent: { create: vi.fn(), findFirst: vi.fn() },
}));
const research = vi.hoisted(() => ({ listChannelUploads: vi.fn(), searchCreativeCommons: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./videoResearch", () => research);

import { channelWorld, findGameplayLibrary, footageHint, footageMenu, isGameChannel, mergeSources, rememberFootage, saveChannelWorld } from "./gameFootage";

const video = (id: string, seconds: number, channelId = "UCcc") => ({
  id,
  title: `GTA 6 gameplay ${id}`,
  channel: "Creator",
  channelId,
  publishedAt: null,
  durationSeconds: seconds,
  thumbnail: null,
  views: null,
  likes: null,
  comments: null,
  tags: ["gta 6"],
  description: "",
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("game footage", () => {
  it("decides each channel's picture from the trend radar, with the niche as a first guess", async () => {
    expect(isGameChannel("GTA 6 secrets and gameplay")).toBe(true);
    expect(isGameChannel("Personal finance")).toBe(false);
    db.autopilotEvent.findFirst.mockResolvedValue(null);
    expect(await channelWorld({ id: "c", niche: "GTA 6" })).toBe("game");
    expect(await channelWorld({ id: "c", niche: "Ocean facts" })).toBe("real");
    db.autopilotEvent.findFirst.mockResolvedValue({ message: "generated" });
    expect(await channelWorld({ id: "c", niche: "GTA 6" })).toBe("generated");
    vi.stubEnv("VISUAL_WORLD", "real");
    expect(await channelWorld({ id: "c", niche: "GTA 6" })).toBe("real");
  });

  it("saves the trend radar's decision only when it changes", async () => {
    db.autopilotEvent.findFirst.mockResolvedValue({ message: "game", createdAt: new Date() });
    await saveChannelWorld("c", "game");
    expect(db.autopilotEvent.create).not.toHaveBeenCalled();
    await saveChannelWorld("c", "real");
    expect(db.autopilotEvent.create.mock.calls[0][0].data).toMatchObject({ action: "visualworld", message: "real", channelId: "c" });
  });

  it("builds a gameplay menu from permitted creators and CC videos, skipping our own and unusable lengths", async () => {
    db.clipCreator.findMany.mockResolvedValue([{ youtubeChannelId: "UCok", name: "Ok Gamer", url: "https://youtube.com/@ok" }]);
    research.listChannelUploads.mockResolvedValue([video("p1", 600, "UCok"), video("short", 20, "UCok")]);
    research.searchCreativeCommons.mockResolvedValue([video("c1", 1200), video("ours", 300, "UCours"), video("p1", 600, "UCok"), video("huge", 3 * 3600)]);
    const library = await findGameplayLibrary({ id: "ch", niche: "GTA 6", youtubeChannelId: "UCours" }, new Date("2027-01-01T00:00:00Z"));
    expect(library.map((s) => [s.video.id, s.license])).toEqual([
      ["p1", "permission"],
      ["c1", "cc-by"],
    ]);
    expect(research.searchCreativeCommons.mock.calls[0][0]).toBe("GTA 6 gameplay");
    expect(footageMenu(library)).toEqual([
      { number: 1, title: "GTA 6 gameplay p1", seconds: 600 },
      { number: 2, title: "GTA 6 gameplay c1", seconds: 1200 },
    ]);
  });

  it("remembers the planner's footage for the project and reads it back", async () => {
    const chosen = [{ video: video("c1", 1200), license: "cc-by" as const, credit: "Creator (link)" }];
    await rememberFootage("p", "ch", chosen);
    const saved = db.autopilotEvent.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ action: "footagehint", projectId: "p", channelId: "ch" });
    db.autopilotEvent.findFirst.mockResolvedValue({ message: saved.message });
    const hint = await footageHint("p");
    expect(hint[0]).toMatchObject({ license: "cc-by", credit: "Creator (link)", video: { id: "c1", durationSeconds: 1200, tags: ["gta 6"] } });

    await rememberFootage("p", "ch", []);
    expect(db.autopilotEvent.create).toHaveBeenCalledTimes(1);
    db.autopilotEvent.findFirst.mockResolvedValue({ message: "not json" });
    expect(await footageHint("p")).toEqual([]);
  });

  it("puts the chosen footage first and keeps three videos", () => {
    const s = (id: string) => ({ video: video(id, 600), license: "cc-by" as const, credit: id });
    expect(mergeSources([s("a")], [s("b"), s("a"), s("c"), s("d")]).map((x) => x.video.id)).toEqual(["a", "b", "c"]);
  });
});
