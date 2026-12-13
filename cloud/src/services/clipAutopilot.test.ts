import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  clipCreator: { findFirst: vi.fn(), update: vi.fn() },
  clipJob: { findMany: vi.fn(), update: vi.fn() },
  videoProject: { count: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ensureSchema", () => ({ ensureCreatorSchema: vi.fn(async () => undefined) }));
const jobs = vi.hoisted(() => ({ createClipJob: vi.fn(), renderClipJob: vi.fn(), updateMoments: vi.fn() }));
vi.mock("./clipJobs", () => jobs);
const research = vi.hoisted(() => ({ listChannelUploads: vi.fn() }));
vi.mock("./videoResearch", () => research);

import { autoClipStep, pickMoments, pickSourceVideo } from "./clipAutopilot";

const NOW = new Date("2026-12-13T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const video = (id: string, extra: object = {}) => ({
  id, title: `V ${id}`, channel: "GTA Guy", channelId: "UCabcdefghijklmnopqrstuv", publishedAt: hoursAgo(10), durationSeconds: 900,
  thumbnail: null, views: 1000, likes: null, comments: null, tags: [], description: "", ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.clipCreator.findFirst.mockResolvedValue({ id: "k1", name: "GTA Guy", channelId: "c1", youtubeChannelId: "UCabcdefghijklmnopqrstuv", channel: { id: "c1", name: "Decibel" } });
  db.videoProject.count.mockResolvedValue(0);
  db.clipJob.findMany.mockResolvedValue([]);
});

describe("pickSourceVideo", () => {
  it("takes the fastest-growing fresh, long, unclipped upload", () => {
    const pick = pickSourceVideo(
      [
        video("old", { publishedAt: hoursAgo(24 * 9), views: 1e6 }),
        video("short", { durationSeconds: 50, views: 1e6 }),
        video("done", { views: 1e6 }),
        video("slow", { publishedAt: hoursAgo(100), views: 2000 }),
        video("fast", { publishedAt: hoursAgo(5), views: 2000 }),
      ],
      new Set(["done"]),
      NOW,
    );
    expect(pick?.id).toBe("fast");
    expect(pickSourceVideo([video("x", { publishedAt: null })], new Set(), NOW)).toBeNull();
  });
});

it("pickMoments keeps the best few above the bar", () => {
  expect(pickMoments([{ id: "a", score: 60 }, { id: "b", score: 90 }, { id: "c", score: 40 }, { id: "d", score: 70 }])).toEqual(["b", "d"]);
  expect(pickMoments([{ id: "a", score: 10 }])).toEqual([]);
});

describe("autoClipStep", () => {
  it("returns null when no creator is due", async () => {
    db.clipCreator.findFirst.mockResolvedValue(null);
    expect(await autoClipStep(NOW)).toBeNull();
  });

  it("claims the creator, clips the best moments of the best upload and starts the worker", async () => {
    research.listChannelUploads.mockResolvedValue([video("v1")]);
    jobs.createClipJob.mockResolvedValue({
      id: "job1",
      moments: [
        { id: "m1", start: 0, end: 30, title: "A", score: 90 },
        { id: "m2", start: 40, end: 70, title: "B", score: 30 },
        { id: "m3", start: 80, end: 110, title: "C", score: 75 },
      ],
    });
    const result = await autoClipStep(NOW);
    expect(db.clipCreator.update).toHaveBeenCalledWith({ where: { id: "k1" }, data: { lastCheckedAt: NOW } });
    expect(jobs.createClipJob).toHaveBeenCalledWith(expect.objectContaining({ channelId: "c1", videoId: "v1", confirmRights: true }), { autoCreated: true });
    expect(jobs.updateMoments.mock.calls[0][1].map((m: { id: string; selected: boolean }) => [m.id, m.selected])).toEqual([
      ["m1", true],
      ["m2", false],
      ["m3", true],
    ]);
    expect(jobs.renderClipJob).toHaveBeenCalledWith("job1");
    expect(result).toMatchObject({ action: "clipped", channelId: "c1" });
  });

  it("skips when the channel already has a queue of clips, or nothing new", async () => {
    db.videoProject.count.mockResolvedValue(6);
    expect((await autoClipStep(NOW))?.action).toBe("skipped");
    db.videoProject.count.mockResolvedValue(0);
    research.listChannelUploads.mockResolvedValue([]);
    expect((await autoClipStep(NOW))?.action).toBe("skipped");
    expect(jobs.createClipJob).not.toHaveBeenCalled();
  });

  it("reports a failure without throwing", async () => {
    research.listChannelUploads.mockRejectedValue(new Error("quota"));
    expect(await autoClipStep(NOW)).toMatchObject({ action: "error", message: expect.stringContaining("quota") });
  });
});
