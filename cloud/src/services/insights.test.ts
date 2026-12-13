import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ videoProject: { findMany: vi.fn() }, clipJob: { findMany: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ensureSchema", () => ({ ensureCreatorSchema: vi.fn(async () => undefined) }));
vi.mock("./youtube", () => ({ getChannelAccessToken: vi.fn() }));

import { channelInsights, clipsForCreator, lengthBucket } from "./insights";

const NOW = new Date("2026-12-13T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const project = (id: string, extra: object = {}) => ({
  id, title: `T ${id}`, topic: "t", youtubeVideoId: `yt${id}`, publishedAt: daysAgo(4), scheduledFor: null,
  viewCount: 400, likeCount: 1, commentCount: 0, scenes: [{ durationSeconds: 20 }, { durationSeconds: 20 }], ...extra,
});
const moment = (projectId: string, start = 0, end = 25) => ({ id: projectId, start, end, title: "m", hook: "h", reason: "r", score: 80, projectId });

beforeEach(() => vi.clearAllMocks());

it("lengthBucket", () => {
  expect([lengthBucket(null), lengthBucket(20), lengthBucket(40), lengthBucket(60), lengthBucket(120), lengthBucket(600)]).toEqual([
    "unknown", "under 30s", "30-45s", "45-60s", "1-3 min", "3 min+",
  ]);
});

describe("channelInsights", () => {
  it("measures from the slot, tags clips by creator and groups only mature videos", async () => {
    db.videoProject.findMany.mockResolvedValue([
      project("a"), // AI, 40s, 400 views over 4 days
      project("b", { scenes: [], viewCount: 3000, publishedAt: daysAgo(5), scheduledFor: daysAgo(3) }), // clip, live 3 days
      project("c", { scenes: [], viewCount: 10, publishedAt: daysAgo(1) }), // too new
    ]);
    db.clipJob.findMany.mockResolvedValue([
      { creatorId: "k1", creator: { name: "GTA Guy" }, moments: [moment("b", 10, 60), moment("c")] },
    ]);
    const { videos, bySource, byLength } = await channelInsights("c1", NOW, [{ videoId: "ytb", views: 3000, avgViewedPct: 82, avgViewSeconds: 40, subsGained: 12 }]);
    expect(db.videoProject.findMany.mock.calls[0][0].where).toMatchObject({ youtubeLocked: false });
    const b = videos.find((v) => v.id === "b")!;
    expect(b).toMatchObject({ source: "Clip: GTA Guy", creatorId: "k1", viewsPerDay: 1000, avgViewedPct: 82, subsGained: 12, lengthBucket: "45-60s", mature: true });
    expect(videos.find((v) => v.id === "c")!.mature).toBe(false);
    expect(bySource.map((g) => [g.key, g.videos, g.avgViewsPerDay])).toEqual([
      ["Clip: GTA Guy", 1, 1000],
      ["AI video", 1, 100],
    ]);
    expect(byLength[0].key).toBe("45-60s");
  });
});

describe("clipsForCreator", () => {
  const g = (key: string, avgViewsPerDay: number, videos = 3) => ({ key, videos, avgViewsPerDay, avgViewedPct: null, subsGained: 0 });
  const groups = [g("Clip: A", 300), g("Clip: B", 100), g("Clip: C", 40), g("AI video", 1000)];
  it("gives winners more clips and losers fewer, once there's enough data", () => {
    expect(clipsForCreator(groups, "A", 2)).toBe(3);
    expect(clipsForCreator(groups, "B", 2)).toBe(2);
    expect(clipsForCreator(groups, "C", 2)).toBe(1);
    expect(clipsForCreator([g("Clip: A", 300, 2), g("Clip: B", 10)], "A", 2)).toBe(2); // too few clips
    expect(clipsForCreator(groups, "New", 2)).toBe(2);
  });
});
