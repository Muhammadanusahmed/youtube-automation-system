import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workerHeartbeat: { findUnique: vi.fn(), upsert: vi.fn() },
  channel: { findMany: vi.fn() },
  autopilotEvent: { findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  videoProject: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./youtube", () => ({ MANAGE_SCOPE: "manage", getChannelAccessToken: vi.fn(async () => "token") }));

import { nextViewerRequest, releaseRequests, replyText, runViewerRequests, type ViewerRequest } from "./viewerRequests";

const NOW = new Date("2027-01-01T12:00:00Z");
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const event = (id: string, v: Partial<ViewerRequest>) => ({
  id,
  message: JSON.stringify({ commentId: `c${id}`, videoId: "v", author: "@sam", request: "map size", likes: 0, status: "open", ...v }),
});
const channel = { id: "ch", name: "decibel player", niche: "GTA 6", language: "en", oauthRefreshTokenEnc: "x", youtubeChannelId: "UCours", oauthScopes: ["manage"] };

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("viewer requests", () => {
  it("saves real requests from new comments, skipping our own comments", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue({ seenAt: new Date(NOW.getTime() - 7 * 3600_000) });
    db.channel.findMany.mockResolvedValue([channel]);
    db.autopilotEvent.findMany.mockResolvedValue([]);
    const comment = (id: string, text: string, author = "UCfan", likes = 0) => ({
      snippet: { videoId: "vid", topLevelComment: { id, snippet: { authorDisplayName: "@fan", authorChannelId: { value: author }, textOriginal: text, likeCount: likes, publishedAt: "2027-01-01T11:00:00Z" } } },
    });
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => json({ items: [comment("k1", "great video"), comment("k2", "do one on the GTA 6 map size!", "UCfan", 12), comment("k3", "thanks all", "UCours")] }));
    vi.stubGlobal("fetch", fetchMock);
    const generateContent = vi.fn(async () => ({ text: JSON.stringify({ requests: [{ comment: 2, request: "GTA 6 map size" }] }) }));

    expect(await runViewerRequests(NOW, { models: { generateContent } } as never)).toEqual({ found: 1, answered: 0 });
    const prompt = (generateContent.mock.calls[0] as unknown as [{ contents: string }])[0].contents;
    expect(prompt).not.toContain("thanks all");
    expect(String(fetchMock.mock.calls[0][0])).toContain("allThreadsRelatedToChannelId=UCours");
    expect(JSON.parse(db.autopilotEvent.create.mock.calls[0][0].data.message)).toMatchObject({ commentId: "k2", request: "GTA 6 map size", likes: 12, status: "open" });
  });

  it("replies to the viewer once their video is published", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    db.channel.findMany.mockResolvedValue([channel]);
    db.autopilotEvent.findMany.mockResolvedValue([event("1", { status: "planned", projectId: "p1" })]);
    db.videoProject.findMany.mockResolvedValue([{ id: "p1", youtubeVideoId: "abc" }]);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ id: "r" }) : json({ items: [] })));
    vi.stubGlobal("fetch", fetchMock);

    expect(await runViewerRequests(NOW)).toEqual({ found: 0, answered: 1 });
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === "POST")!;
    expect(String(post[0])).toContain("/comments?part=snippet");
    expect(JSON.parse(String(post[1]!.body))).toEqual({ snippet: { parentId: "c1", textOriginal: replyText({ author: "@sam" } as ViewerRequest, "abc") } });
    expect(JSON.parse(db.autopilotEvent.update.mock.calls[0][0].data.message)).toMatchObject({ status: "answered" });
  });

  it("doesn't reply when replies are off or the channel never allowed it", async () => {
    vi.stubEnv("VIEWER_REPLIES", "off");
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    db.channel.findMany.mockResolvedValue([channel]);
    db.autopilotEvent.findMany.mockResolvedValue([event("1", { status: "planned", projectId: "p1" })]);
    vi.stubGlobal("fetch", vi.fn(async () => json({ items: [] })));
    expect(await runViewerRequests(NOW)).toEqual({ found: 0, answered: 0 });
    expect(db.videoProject.findMany).not.toHaveBeenCalled();
  });

  it("answers the most liked open request first and puts a dropped one back in the queue", async () => {
    db.autopilotEvent.findMany.mockResolvedValue([event("3", { likes: 2 }), event("2", { likes: 40 }), event("1", { likes: 40, status: "answered" }), event("4", { likes: 99, tries: 2 })]);
    expect((await nextViewerRequest("ch", NOW))?.eventId).toBe("2");
    db.autopilotEvent.findMany.mockResolvedValue([event("5", { status: "planned", projectId: "p9" })]);
    await releaseRequests("p9", "ch", NOW);
    expect(JSON.parse(db.autopilotEvent.update.mock.calls[0][0].data.message)).toMatchObject({ status: "open", tries: 1 });
    expect(JSON.parse(db.autopilotEvent.update.mock.calls[0][0].data.message).projectId).toBeUndefined();
  });

  it("tags the viewer in the reply", () => {
    expect(replyText({ author: "@sam" } as ViewerRequest, "abc")).toBe("@sam You asked for it, so we made it: https://youtu.be/abc Thanks for the idea!");
  });
});
