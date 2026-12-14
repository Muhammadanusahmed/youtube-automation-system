import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workerHeartbeat: { findUnique: vi.fn(), upsert: vi.fn() },
  autopilotEvent: { findMany: vi.fn(), create: vi.fn() },
  videoProject: { findUnique: vi.fn() },
  clipCreator: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const mailer = vi.hoisted(() => ({ mailConfigured: vi.fn(), sendEmail: vi.fn() }));
vi.mock("./mailer", () => mailer);

import { buildScoutEmail, isRelevant, parseCampaignPage, parseDiscover, remindCampaignSubmit, runCampaignScout } from "./campaignScout";

const NOW = new Date("2026-12-14T09:00:00Z");
const ID = (n: number) => `0000000${n}-1111-2222-3333-444444444444`;
const row = (n: number, title: string, pay = "$1/1K", budget = "$3.8K/$15K") =>
  `<a class="row" href="/c/campaigns/${ID(n)}"><div><span>${title}</span><span>Verified</span></div><div>${pay}</div><div>${budget}</div></a>`;
const DISCOVER = `<html><body><h2>New campaigns</h2>${row(1, "Jynxzi Gaming Campaign (Reach)")}${row(2, "My Only Vice (feat. The Weeknd)")}${row(
  3,
  "Call of Duty MW4 (en Fran&ccedil;ais) French Clipping",
  "$2/1K",
)}${row(4, "GTA 6 Music Clipping Campaign (Placements)", "$0.50/1K", "$3.6K/$4K")}<h2>All</h2>${row(1, "Jynxzi Gaming Campaign (Reach)")}</body></html>`;

const page = (html: string) => new Response(html, { status: 200 });

beforeEach(() => {
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
  mailer.mailConfigured.mockReset();
  mailer.sendEmail.mockReset();
  db.workerHeartbeat.findUnique.mockResolvedValue(null);
  db.workerHeartbeat.upsert.mockResolvedValue({});
  db.autopilotEvent.findMany.mockResolvedValue([]);
  db.autopilotEvent.create.mockResolvedValue({});
});

describe("parseDiscover", () => {
  it("reads each campaign once with its title, pay and budget", () => {
    const list = parseDiscover(DISCOVER);
    expect(list.map((c) => c.id)).toEqual([ID(1), ID(2), ID(3), ID(4)]);
    expect(list[0]).toMatchObject({ title: "Jynxzi Gaming Campaign (Reach)", pay: "$1/1K", budget: "$3.8K/$15K", url: `https://contentrewards.com/c/campaigns/${ID(1)}` });
  });

  it("keeps English gaming campaigns only", () => {
    const keep = parseDiscover(DISCOVER).filter((c) => isRelevant(c)).map((c) => c.title);
    expect(keep).toEqual(["Jynxzi Gaming Campaign (Reach)", "GTA 6 Music Clipping Campaign (Placements)"]);
  });
});

describe("parseCampaignPage", () => {
  it("notices a paused campaign and whether YouTube Shorts count", () => {
    expect(parseCampaignPage("<p>Status: Paused</p><p>Post on TikTok or YouTube Shorts</p>")).toMatchObject({ paused: true, youtube: true });
    expect(parseCampaignPage("<p>Active</p><p>TikTok only</p>")).toMatchObject({ paused: false, youtube: false });
  });
});

describe("runCampaignScout", () => {
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/c/discover")) return page(DISCOVER);
    if (u.endsWith(ID(4))) return page("<p>Paused. Budget fully spent.</p><p>YouTube Shorts</p>");
    return page("<p>Active campaign. Post on YouTube Shorts and TikTok.</p>");
  }) as unknown as typeof fetch;

  it("waits 20 hours between runs unless forced", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue({ engine: "CAMPAIGN_SCOUT", seenAt: new Date(NOW.getTime() - 3_600_000) });
    expect(await runCampaignScout(NOW, { fetcher })).toBeNull();
  });

  it("emails new open campaigns once and records them", async () => {
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: true });
    const result = await runCampaignScout(NOW, { fetcher });
    expect(result).toMatchObject({ listed: 4, relevant: 2 });
    expect(result?.emailed.map((c) => c.id)).toEqual([ID(1)]); // the GTA one is paused
    expect(mailer.sendEmail.mock.calls[0][0].text).toContain(`https://contentrewards.com/c/campaigns/${ID(1)}`);
    expect(db.autopilotEvent.create.mock.calls[0][0].data.message).toContain(`[${ID(1)}]`);

    db.autopilotEvent.findMany.mockResolvedValue([{ message: `Campaign scout found: [${ID(1)}] Jynxzi` }]);
    mailer.sendEmail.mockClear();
    expect((await runCampaignScout(NOW, { force: true, fetcher }))?.emailed).toEqual([]);
    expect(mailer.sendEmail).not.toHaveBeenCalled();
  });

  it("reports a page it can't read instead of throwing", async () => {
    const broken = vi.fn(async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    expect((await runCampaignScout(NOW, { fetcher: broken }))?.error).toContain("503");
    const empty = vi.fn(async () => page("<html></html>")) as unknown as typeof fetch;
    expect((await runCampaignScout(NOW, { force: true, fetcher: empty }))?.error).toContain("layout");
  });

  it("keeps a found campaign for later when the email fails", async () => {
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: false, error: "Resend 500" });
    expect((await runCampaignScout(NOW, { fetcher }))?.error).toBe("Resend 500");
    expect(db.autopilotEvent.create).not.toHaveBeenCalled();
  });
});

describe("emails", () => {
  it("lists each campaign with pay, budget and link", () => {
    const { subject, text } = buildScoutEmail([
      { id: ID(1), url: "https://x/1", title: "Jynxzi", pay: "$1/1K", budget: "$3.8K/$15K", text: "", detail: { paused: false, youtube: true, summary: "" } },
    ]);
    expect(subject).toBe("Campaign scout: 1 nayi gaming campaign");
    expect(text).toContain("1. Jynxzi\n   Paise: $1/1K · Budget: $3.8K/$15K · YouTube: haan\n   Link: https://x/1");
  });

  it("reminds to submit a campaign creator's clip", async () => {
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: true });
    const creator = { name: "Jynxzi", url: "https://youtube.com/@jynxzi", creditLine: "#jynxzi #clipping", permissionProof: "Joined https://contentrewards.com/c/campaigns/abc on 14 Dec", active: true };
    db.videoProject.findUnique.mockResolvedValue({ channelId: "c1", title: "Huge clutch", description: "hook\n\n#jynxzi #clipping", scheduledFor: new Date("2026-12-14T17:00:00Z"), topic: 'Clip from "x"' });
    db.clipCreator.findMany.mockResolvedValue([creator]);
    expect(await remindCampaignSubmit("p1", "yt123")).toBe(true);
    const { subject, text } = mailer.sendEmail.mock.calls[0][0];
    expect(subject).toBe("Submit karein: Jynxzi ka clip YouTube par");
    expect(text).toContain("https://youtube.com/shorts/yt123");
    expect(text).toContain("Campaign: https://contentrewards.com/c/campaigns/abc");
    expect(text).toContain("14 Dec 2026, 22:00 (Pakistan time)");
  });

  it("stays quiet for ordinary clips and videos", async () => {
    mailer.mailConfigured.mockReturnValue(true);
    db.videoProject.findUnique.mockResolvedValue({ channelId: "c1", title: "t", description: "Credit: X", scheduledFor: null, topic: 'Clip from "x"' });
    db.clipCreator.findMany.mockResolvedValue([{ name: "X", url: "u", creditLine: null, permissionProof: "Their comment on youtube", active: true }]);
    expect(await remindCampaignSubmit("p1", "yt")).toBe(false);
    db.videoProject.findUnique.mockResolvedValue({ channelId: "c1", title: "t", description: "d", scheduledFor: null, topic: "GTA 6 map" });
    expect(await remindCampaignSubmit("p1", "yt")).toBe(false);
    expect(mailer.sendEmail).not.toHaveBeenCalled();
  });
});
