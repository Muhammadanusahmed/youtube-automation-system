import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workerHeartbeat: { findUnique: vi.fn(), upsert: vi.fn() },
  channel: { findMany: vi.fn() },
  videoProject: { findMany: vi.fn() },
  autopilotEvent: { create: vi.fn(), findFirst: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./youtube", () => ({ getChannelAccessToken: vi.fn(async () => "token") }));

import { buildTopicPrompt } from "./topicPlanner";
import { formatBrief, latestTrendBrief, ownWinners, rankTrending, runTrendRadar } from "./trendRadar";

const NOW = new Date("2026-12-25T12:00:00Z");
const video = (id: string, views: number, subscribers: number | null, ageDays: number) => ({ id, title: id, channel: "c", views, subscribers, ageDays, durationSeconds: 30 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.stubEnv("GEMINI_API_KEY", "k");
});

describe("rankTrending", () => {
  it("ranks by views per day and keeps small-channel outliers", () => {
    const out = rankTrending([video("big", 1_000_000, 5_000_000, 5), video("fast", 300_000, 2_000_000, 1), video("tiny", 20_000, 1_000, 4), video("zero", 0, 10, 1)], 3);
    expect(out.map((v) => v.id)).toEqual(["fast", "big", "tiny"]);
    expect(out.find((v) => v.id === "tiny")?.outlier).toBe(20);
  });
});

describe("ownWinners", () => {
  it("finds videos that beat the median twice over, and the weakest ones", () => {
    const views = [900, 520, 200, 180, 150, 120, 60, 40];
    const r = ownWinners(views.map((v, i) => ({ title: `v${i}`, views: v })));
    expect(r.median).toBe(165);
    expect(r.winners.map((w) => w.views)).toEqual([900, 520]);
    expect(r.losers.map((w) => w.views)).toEqual([40, 60, 120]);
  });
  it("needs real views to call something a winner", () => {
    expect(ownWinners([{ title: "a", views: 30 }, { title: "b", views: 5 }]).winners).toEqual([]);
  });
});

describe("runTrendRadar", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("writes a brief for each autopilot channel, once a day", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    db.channel.findMany.mockResolvedValue([{ id: "c1", name: "decibel player", niche: "GTA 6", language: "en", defaultFormat: "SHORT", targetAudience: null, oauthRefreshTokenEnc: "x", youtubeChannelId: "UCours" }]);
    db.videoProject.findMany.mockResolvedValue([{ title: "GTA 6 Police AI", topic: "t", viewCount: 520 }, { title: "b", topic: "t", viewCount: 90 }, { title: "c", topic: "t", viewCount: 80 }]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("chart=mostPopular"))
        return json({
          items: [
            { id: "m1", snippet: { title: "Minecraft castle build", channelId: "UCm", channelTitle: "M", publishedAt: "2026-12-30T12:00:00Z" }, statistics: { viewCount: "900000", likeCount: "30000" } },
            { id: "m2", snippet: { title: "GTA 6 secret mission found", channelId: "UCg", channelTitle: "G", publishedAt: "2026-12-30T12:00:00Z" }, statistics: { viewCount: "400000" } },
          ],
        });
      if (url.includes("/search?")) return json({ items: [{ id: { videoId: "aaaaaaaaaaa" } }, { id: { videoId: "ooooooooooo" } }] });
      if (url.includes("/videos?"))
        return json({
          items: [
            { id: "aaaaaaaaaaa", snippet: { title: "GTA 6 map leak", channelId: "UCx", channelTitle: "X", publishedAt: "2026-12-24T12:00:00Z" }, statistics: { viewCount: "50000", likeCount: "4000", commentCount: "1000" }, contentDetails: { duration: "PT45S" } },
            { id: "ooooooooooo", snippet: { title: "our own", channelId: "UCours", channelTitle: "us", publishedAt: "2026-12-24T12:00:00Z" }, statistics: { viewCount: "9" } },
          ],
        });
      if (url.includes("/channels?")) return json({ items: [{ id: "UCx", statistics: { subscriberCount: "2000" } }] });
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const generateContent = vi.fn(async () => ({ text: JSON.stringify({ patterns: ["Leak + number titles"], hotTopics: ["GTA 6 map"], doubleDown: ["Police AI part 2"], avoid: [] }) }));

    expect(await runTrendRadar(NOW, { models: { generateContent } } as never)).toBe(1);
    const prompt = (generateContent.mock.calls[0] as unknown as [{ contents: string }])[0].contents;
    expect(prompt).toContain('"GTA 6 map leak" by X: 50000/day, 25x subs, 10% likes+comments, 45s');
    // YouTube's own Trending in Gaming chart, videos about our game first.
    expect(prompt).toContain("What YouTube's algorithm is pushing right now");
    expect(prompt.indexOf("GTA 6 secret mission found")).toBeLessThan(prompt.indexOf("Minecraft castle build"));
    expect(prompt).not.toContain("our own");
    expect(prompt).toContain('"GTA 6 Police AI": 520 views');
    expect(String(fetchMock.mock.calls[0][0])).toContain("videoDuration=short");
    expect(db.autopilotEvent.create.mock.calls[0][0].data).toMatchObject({ action: "trends", channelId: "c1", message: expect.stringContaining("Police AI part 2") });

    db.workerHeartbeat.findUnique.mockResolvedValue({ seenAt: new Date(NOW.getTime() - 60_000) });
    expect(await runTrendRadar(NOW)).toBe(0);
  });

  it("gives the planner only a recent brief", async () => {
    db.autopilotEvent.findFirst.mockResolvedValue({ message: "brief" });
    expect(await latestTrendBrief("c1", NOW)).toBe("brief");
    expect(db.autopilotEvent.findFirst.mock.calls[0][0].where.createdAt.gte).toEqual(new Date(NOW.getTime() - 3 * 86_400_000));
  });
});

describe("topic planner", () => {
  it("reads the trend brief", () => {
    const brief = formatBrief({ patterns: ["p"], hotTopics: ["GTA 6 map"], doubleDown: [], avoid: [] });
    const { system } = buildTopicPrompt({ niche: "GTA 6", format: "SHORT", recentTopics: [], trends: brief });
    expect(system).toContain("Trend radar from real YouTube data");
    expect(system).toContain("- GTA 6 map");
    expect(system).not.toContain("Double down");
  });
});
