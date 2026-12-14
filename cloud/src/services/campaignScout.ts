import { optionalEnv } from "@/lib/env";
import { errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { creditFor } from "./clipCreators";
import { mailConfigured, sendEmail } from "./mailer";

/**
 * Campaign scout: once a day, read Content Rewards' public campaign list, keep the gaming
 * campaigns we haven't seen, check each campaign page for YouTube Shorts and a paused state, and
 * email the new ones. Joining a campaign and submitting clips stay with the operator: the site
 * has no API for them, and a bot acting inside their account could get it banned.
 */

export const DISCOVER_URL = "https://contentrewards.com/c/discover";
const CAMPAIGN_BASE = "https://contentrewards.com/c/campaigns/";
export const SCOUT_HEARTBEAT = "CAMPAIGN_SCOUT";
const SCOUT_INTERVAL_MS = 20 * 60 * 60 * 1000;
/** At most this many campaign pages are opened per run. */
const MAX_DETAIL_FETCHES = 8;

/** What a campaign is about. Override with CAMPAIGN_KEYWORDS (comma-separated). */
export const DEFAULT_KEYWORDS = [
  "gta", "grand theft", "gaming", "gameplay", "game", "fortnite", "valorant", "call of duty", "cod ", "warzone",
  "minecraft", "roblox", "overwatch", "apex", "rainbow six", "r6", "rockstar", "playstation", "xbox", "nintendo",
  "steam", "streamer", "twitch", "kick stream", "jynxzi", "nogla", "sypherpk", "kai cenat", "ishowspeed",
];
/** Our viewers are American: skip campaigns made for other languages. */
const OTHER_LANGUAGE = /non-english|arabic|عربي|français|french|en español|espa[nñ]ol|hablando|deutsch|portugu[eê]s|\bFR\b|\bFRANCE\b/i;

export interface Campaign {
  id: string;
  url: string;
  title: string;
  pay: string | null;
  budget: string | null;
  text: string;
}

export interface CampaignDetail {
  paused: boolean;
  youtube: boolean;
  summary: string;
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");

/** Visible text of an HTML fragment, one space between pieces. */
export function htmlText(html: string): string {
  return decode(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

const PAY = /(?:Up to\s+)?\$\d+(?:\.\d+)?(?:\s*[–-]\s*\$\d+(?:\.\d+)?)?\s*(?:\/|per)\s*1K/i;
const BUDGET = /\$\d+(?:\.\d+)?K?\s*\/\s*\$\d+(?:\.\d+)?K?/i;

/**
 * Campaigns on the discover page: each link to /c/campaigns/<id>, with the text from it up to the
 * next campaign link (the row's title, pay and budget). A campaign listed twice keeps its first row.
 */
export function parseDiscover(html: string): Campaign[] {
  const link = /href="(?:https:\/\/contentrewards\.com)?\/c\/campaigns\/([0-9a-f-]{36})"/gi;
  const hits = [...html.matchAll(link)].map((m) => ({ id: m[1].toLowerCase(), at: m.index ?? 0 }));
  const out = new Map<string, Campaign>();
  hits.forEach((hit, i) => {
    if (out.has(hit.id)) return;
    const end = i + 1 < hits.length ? hits[i + 1].at : Math.min(html.length, hit.at + 4000);
    const text = htmlText(html.slice(hit.at, end).replace(/^[^>]*>/, "")).slice(0, 600);
    if (!text) return;
    const pay = text.match(PAY)?.[0] ?? null;
    const budget = text.match(BUDGET)?.[0]?.replace(/\s+/g, "") ?? null;
    // The title is what comes before the numbers.
    const cut = [pay, budget].map((s) => (s ? text.indexOf(s) : -1)).filter((n) => n > 0);
    const title = (cut.length ? text.slice(0, Math.min(...cut)) : text).replace(/\b(Verified|New)\b/g, "").trim().slice(0, 160);
    out.set(hit.id, { id: hit.id, url: `${CAMPAIGN_BASE}${hit.id}`, title: title || "Untitled campaign", pay, budget, text });
  });
  return [...out.values()];
}

function keywords(): string[] {
  const custom = optionalEnv("CAMPAIGN_KEYWORDS");
  return custom ? custom.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean) : DEFAULT_KEYWORDS;
}

/** Gaming campaigns in English. */
export function isRelevant(campaign: Campaign, words: string[] = keywords()): boolean {
  const hay = ` ${campaign.title} ${campaign.text} `.toLowerCase();
  if (OTHER_LANGUAGE.test(`${campaign.title} ${campaign.text}`)) return false;
  return words.some((w) => hay.includes(w));
}

/** Paused state, YouTube Shorts and the brief, from a campaign page. */
export function parseCampaignPage(html: string): CampaignDetail {
  const text = htmlText(html);
  return {
    paused: /\b(paused|ended|budget (?:is )?(?:fully )?(?:spent|exhausted)|no longer accepting)\b/i.test(text),
    youtube: /youtube/i.test(text),
    summary: text.slice(0, 2000),
  };
}

async function get(url: string, fetcher: typeof fetch): Promise<string> {
  const res = await fetcher(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; campaign-scout/1.0)", Accept: "text/html" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

/** Campaign ids already emailed (kept in the activity log, so no table is needed). */
async function seenIds(): Promise<Set<string>> {
  const rows = await prisma.autopilotEvent.findMany({ where: { action: "campaign" }, select: { message: true }, orderBy: { createdAt: "desc" }, take: 500 });
  return new Set(rows.flatMap((r) => [...r.message.matchAll(/\[([0-9a-f-]{36})\]/g)].map((m) => m[1])));
}

export function buildScoutEmail(found: Array<Campaign & { detail: CampaignDetail | null }>) {
  const subject = `Campaign scout: ${found.length} nayi gaming campaign${found.length === 1 ? "" : "s"}`;
  const text = [
    "Assalam o Alaikum Hamza,",
    "",
    "Content Rewards par ye nayi gaming campaigns mili hain:",
    "",
    ...found.flatMap((c, i) => [
      `${i + 1}. ${c.title}`,
      `   Paise: ${c.pay ?? "page par dekhein"}${c.budget ? ` · Budget: ${c.budget}` : ""}${c.detail ? ` · YouTube: ${c.detail.youtube ? "haan" : "nahi likha"}` : ""}`,
      `   Link: ${c.url}`,
      "",
    ]),
    "Pasand aaye to: campaign kholein → Join → rules parhein. Phir Studio → Clips → Creators mein us creator ka channel daalein,",
    "permission mein campaign ka link, aur 'Credit line' mein campaign ke hashtags aur link. Auto-clip ON karein.",
    "",
    "- Lumen",
  ].join("\n");
  return { subject, text };
}

export interface ScoutResult {
  listed: number;
  relevant: number;
  emailed: Campaign[];
  error?: string;
}

/** One scout run. Paced to once in 20 hours unless forced. Null when not due. */
export async function runCampaignScout(now: Date = new Date(), { force = false, fetcher = fetch as typeof fetch } = {}): Promise<ScoutResult | null> {
  if (!force) {
    const beat = await prisma.workerHeartbeat.findUnique({ where: { engine: SCOUT_HEARTBEAT } });
    if (beat && now.getTime() - beat.seenAt.getTime() < SCOUT_INTERVAL_MS) return null;
  }
  await prisma.workerHeartbeat.upsert({ where: { engine: SCOUT_HEARTBEAT }, create: { engine: SCOUT_HEARTBEAT, seenAt: now }, update: { seenAt: now } });

  let listed: Campaign[];
  try {
    listed = parseDiscover(await get(DISCOVER_URL, fetcher));
  } catch (error) {
    return { listed: 0, relevant: 0, emailed: [], error: `Discover page: ${errorMessage(error)}` };
  }
  if (!listed.length) return { listed: 0, relevant: 0, emailed: [], error: "No campaigns found on the discover page; its layout may have changed." };

  const relevant = listed.filter((c) => isRelevant(c));
  const seen = await seenIds();
  const fresh = relevant.filter((c) => !seen.has(c.id));
  const checked: Array<Campaign & { detail: CampaignDetail | null }> = [];
  for (const [i, campaign] of fresh.entries()) {
    const detail = i < MAX_DETAIL_FETCHES ? await get(campaign.url, fetcher).then(parseCampaignPage).catch(() => null) : null;
    checked.push({ ...campaign, detail });
  }
  // Paused campaigns, and ones that clearly don't take YouTube, aren't worth a click.
  const worth = checked.filter((c) => !c.detail || (!c.detail.paused && c.detail.youtube)).slice(0, 10);
  if (!worth.length) return { listed: listed.length, relevant: relevant.length, emailed: [] };

  let emailError: string | undefined;
  if (mailConfigured()) {
    const result = await sendEmail(buildScoutEmail(worth));
    if (!result.sent) emailError = result.error;
  } else {
    emailError = "email not configured";
  }
  if (emailError && emailError !== "email not configured") return { listed: listed.length, relevant: relevant.length, emailed: [], error: emailError };
  // Logged even without email, so the activity page shows them and they aren't reported again.
  await prisma.autopilotEvent.create({
    data: {
      level: "info",
      action: "campaign",
      message: `Campaign scout found: ${worth.map((c) => `[${c.id}] ${c.title} (${c.pay ?? "?"})`).join("; ")}`.slice(0, 2000),
    },
  });
  return { listed: listed.length, relevant: relevant.length, emailed: worth };
}

const CAMPAIGN_LINK = /https?:\/\/(?:www\.)?(?:contentrewards\.com|whop\.com)\/\S+/i;

/**
 * After a clip from a campaign creator (their permission is a Content Rewards or Whop link) goes to
 * YouTube: email the clip and campaign links, since campaigns want a submission within about
 * 30 minutes of the clip going public. Best effort; returns whether an email went out.
 */
export async function remindCampaignSubmit(projectId: string, youtubeVideoId: string): Promise<boolean> {
  if (!mailConfigured()) return false;
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    select: { channelId: true, title: true, description: true, scheduledFor: true, topic: true },
  });
  if (!project?.description || !project.topic.startsWith("Clip from")) return false;
  const creators = await prisma.clipCreator.findMany({ where: { channelId: project.channelId, active: true } });
  const creator = creators.find((c) => CAMPAIGN_LINK.test(c.permissionProof) && project.description!.includes(creditFor(c)));
  if (!creator) return false;
  const campaign = creator.permissionProof.match(CAMPAIGN_LINK)![0];
  const live = project.scheduledFor
    ? project.scheduledFor.toLocaleString("en-GB", { timeZone: "Asia/Karachi", dateStyle: "medium", timeStyle: "short" }) + " (Pakistan time)"
    : "abhi";
  const result = await sendEmail({
    subject: `Submit karein: ${creator.name} ka clip YouTube par`,
    text: [
      "Assalam o Alaikum Hamza,",
      "",
      `${creator.name} ki campaign ka clip upload ho gaya: "${project.title ?? "clip"}".`,
      `Public hoga: ${live}. Public hone ke 30 minute ke andar campaign par submit karein.`,
      "",
      `Clip: https://youtube.com/shorts/${youtubeVideoId}`,
      `Campaign: ${campaign}`,
      "",
      "- Lumen",
    ].join("\n"),
  });
  return result.sent;
}
