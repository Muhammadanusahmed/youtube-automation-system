import { z } from "zod";
import type { Channel } from "@/generated/prisma/client";
import { ProjectStatus } from "@/generated/prisma/enums";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";
import { getChannelAccessToken } from "./youtube";

/**
 * Trend radar, once a day per autopilot channel:
 *   - what is blowing up in the niche right now: videos from the last 7 days ranked by views per
 *     day, and by views per subscriber (a small channel's hit is a format anyone can copy);
 *   - which of our own recent videos beat the channel's usual views, so the planner makes more
 *     like them (follow-ups, the same angle on a new subject).
 * Gemini turns both into a short brief that the topic planner reads before every new video.
 * Costs about 102 of YouTube's 10,000 daily quota units per channel.
 */

const DAY = 86_400_000;
export const TREND_HEARTBEAT = "TREND_RADAR";
const TREND_INTERVAL_MS = 20 * 60 * 60 * 1000;
/** A brief older than this is stale and no longer given to the planner. */
const BRIEF_MAX_AGE_MS = 3 * DAY;

export interface TrendVideo {
  id: string;
  title: string;
  channel: string;
  views: number;
  subscribers: number | null;
  ageDays: number;
  durationSeconds: number | null;
}

export interface RankedTrend extends TrendVideo {
  viewsPerDay: number;
  /** Views per subscriber; null when the channel hides its count. */
  outlier: number | null;
}

/** The niche's hottest videos: fastest views first, keeping the small-channel outliers too. */
export function rankTrending(videos: TrendVideo[], limit = 15): RankedTrend[] {
  const ranked = videos
    .filter((v) => v.views > 0)
    .map((v) => ({ ...v, viewsPerDay: Math.round(v.views / Math.max(v.ageDays, 0.5)), outlier: v.subscribers ? Math.round((v.views / v.subscribers) * 10) / 10 : null }));
  const byPace = [...ranked].sort((a, b) => b.viewsPerDay - a.viewsPerDay);
  const byOutlier = ranked.filter((v) => (v.outlier ?? 0) >= 3).sort((a, b) => (b.outlier ?? 0) - (a.outlier ?? 0));
  const out: RankedTrend[] = [];
  for (const v of [...byPace.slice(0, Math.ceil(limit * 0.6)), ...byOutlier, ...byPace]) {
    if (out.length >= limit) break;
    if (!out.some((o) => o.id === v.id)) out.push(v);
  }
  return out;
}

export interface OwnVideo {
  title: string;
  views: number;
}

/** Our videos that clearly beat the channel's median, best first, and the weakest ones. */
export function ownWinners(videos: OwnVideo[]): { median: number; winners: OwnVideo[]; losers: OwnVideo[] } {
  const sorted = [...videos].sort((a, b) => b.views - a.views);
  if (!sorted.length) return { median: 0, winners: [], losers: [] };
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid].views : Math.round((sorted[mid - 1].views + sorted[mid].views) / 2);
  const winners = sorted.filter((v) => v.views >= Math.max(100, median * 2)).slice(0, 5);
  const losers = sorted.length >= 6 ? sorted.slice(-3).reverse() : [];
  return { median, winners, losers };
}

async function ytGet<T>(path: string, params: Record<string, string>, token: string): Promise<T> {
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new PipelineError("PROVIDER", `YouTube ${path} failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return (await res.json()) as T;
}

const isoSeconds = (iso: string | undefined) => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? "");
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : null;
};

type RadarChannel = Pick<Channel, "id" | "name" | "niche" | "language" | "defaultFormat" | "targetAudience" | "oauthRefreshTokenEnc" | "youtubeChannelId">;

/** Videos in the niche from the last 7 days, most viewed first, with their channels' subscriber counts. */
export async function fetchNicheTrends(channel: RadarChannel, now: Date): Promise<TrendVideo[]> {
  const token = await getChannelAccessToken(channel);
  const shorts = channel.defaultFormat === "SHORT";
  const search = await ytGet<{ items?: Array<{ id?: { videoId?: string } }> }>(
    "search",
    {
      part: "id",
      q: channel.niche,
      type: "video",
      order: "viewCount",
      maxResults: "30",
      publishedAfter: new Date(now.getTime() - 7 * DAY).toISOString(),
      relevanceLanguage: (channel.language || "en").slice(0, 2),
      regionCode: "US",
      ...(shorts ? { videoDuration: "short" } : {}),
    },
    token,
  );
  const ids = (search.items ?? []).map((i) => i.id?.videoId).filter((id): id is string => Boolean(id));
  if (!ids.length) return [];
  const videos = await ytGet<{
    items?: Array<{ id: string; snippet?: { title?: string; channelId?: string; channelTitle?: string; publishedAt?: string }; statistics?: { viewCount?: string }; contentDetails?: { duration?: string } }>;
  }>("videos", { part: "snippet,statistics,contentDetails", id: ids.join(",") }, token);
  const items = (videos.items ?? []).filter((v) => v.snippet?.channelId !== channel.youtubeChannelId);
  const channelIds = [...new Set(items.map((v) => v.snippet?.channelId).filter((id): id is string => Boolean(id)))];
  const subs = new Map<string, number>();
  if (channelIds.length) {
    const chans = await ytGet<{ items?: Array<{ id: string; statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean } }> }>(
      "channels",
      { part: "statistics", id: channelIds.slice(0, 50).join(",") },
      token,
    );
    for (const c of chans.items ?? []) if (!c.statistics?.hiddenSubscriberCount && c.statistics?.subscriberCount) subs.set(c.id, Number(c.statistics.subscriberCount));
  }
  return items.map((v) => ({
    id: v.id,
    title: v.snippet?.title ?? "",
    channel: v.snippet?.channelTitle ?? "?",
    views: Number(v.statistics?.viewCount ?? 0),
    subscribers: subs.get(v.snippet?.channelId ?? "") ?? null,
    ageDays: Math.max(0, (now.getTime() - new Date(v.snippet?.publishedAt ?? now).getTime()) / DAY),
    durationSeconds: isoSeconds(v.contentDetails?.duration),
  }));
}

const BriefSchema = z.object({
  patterns: z.array(z.string()).describe("3-6 concrete patterns the hits share: title formulas, hook styles, subjects, length. Each one line."),
  hotTopics: z.array(z.string()).describe("3-6 subjects in the niche that are hot this week and that this channel could cover with its own angle."),
  doubleDown: z.array(z.string()).describe("2-4 follow-up ideas built on this channel's own best videos (a part 2, the same angle on a new subject). Empty if there are none."),
  avoid: z.array(z.string()).describe("1-3 things this channel's weakest videos did that it should stop. Empty if unknown."),
});
export type TrendBrief = z.infer<typeof BriefSchema>;

export function formatBrief(brief: TrendBrief): string {
  const section = (title: string, lines: string[]) => (lines.length ? `${title}:\n${lines.slice(0, 6).map((l) => `- ${l.trim()}`).join("\n")}` : "");
  return [
    section("What is working in the niche this week", brief.patterns),
    section("Hot subjects right now (cover with our own angle, never copy)", brief.hotTopics),
    section("Double down on our own winners", brief.doubleDown),
    section("Stop doing", brief.avoid),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function buildTrendBrief(channel: RadarChannel, now: Date, client?: GeminiClient): Promise<string | null> {
  const trends = rankTrending(await fetchNicheTrends(channel, now));
  const own = await prisma.videoProject.findMany({
    where: { channelId: channel.id, status: ProjectStatus.PUBLISHED, youtubeLocked: false, viewCount: { not: null }, publishedAt: { gte: new Date(now.getTime() - 45 * DAY) } },
    select: { title: true, topic: true, viewCount: true },
  });
  const mine = ownWinners(own.map((p) => ({ title: p.title ?? p.topic, views: p.viewCount ?? 0 })));
  if (!trends.length && !mine.winners.length) return null;

  const prompt = [
    `Niche: ${channel.niche}. Format: ${channel.defaultFormat === "SHORT" ? "YouTube Shorts" : "long-form"}. Audience: ${channel.targetAudience?.trim() || "United States viewers"}.`,
    trends.length
      ? `Hottest niche videos from the last 7 days (views per day; views per subscriber where known; length):\n${trends
          .map((t) => `- "${t.title}" by ${t.channel}: ${t.viewsPerDay}/day${t.outlier !== null ? `, ${t.outlier}x subs` : ""}${t.durationSeconds ? `, ${t.durationSeconds}s` : ""}`)
          .join("\n")}`
      : "",
    mine.winners.length ? `This channel's best recent videos (its median is ${mine.median} views):\n${mine.winners.map((w) => `- "${w.title}": ${w.views} views`).join("\n")}` : "",
    mine.losers.length ? `This channel's weakest recent videos:\n${mine.losers.map((w) => `- "${w.title}": ${w.views} views`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const { value } = await generateGeminiJson({
    task: "Trend radar",
    systemInstruction:
      "You are a YouTube growth analyst. From real view data, say concretely what makes videos in this niche win right now and what this channel should make next. Be specific (name the formula, the subject), never generic advice. Never suggest copying another creator's video or misleading titles.",
    prompt,
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(BriefSchema)),
    parse: (text) => BriefSchema.parse(parseJsonText(text)),
    client,
  });
  return formatBrief(value);
}

/** Refresh each autopilot channel's trend brief, at most once every 20 hours. */
export async function runTrendRadar(now: Date = new Date(), client?: GeminiClient): Promise<number> {
  const beat = await prisma.workerHeartbeat.findUnique({ where: { engine: TREND_HEARTBEAT } });
  if (beat && now.getTime() - beat.seenAt.getTime() < TREND_INTERVAL_MS) return 0;
  await prisma.workerHeartbeat.upsert({ where: { engine: TREND_HEARTBEAT }, create: { engine: TREND_HEARTBEAT, seenAt: now }, update: { seenAt: now } });
  const channels = await prisma.channel.findMany({
    where: { autopilot: true, isActive: true, oauthRefreshTokenEnc: { not: null } },
    select: { id: true, name: true, niche: true, language: true, defaultFormat: true, targetAudience: true, oauthRefreshTokenEnc: true, youtubeChannelId: true },
    take: 5,
  });
  let made = 0;
  for (const channel of channels) {
    try {
      const brief = await buildTrendBrief(channel, now, client);
      if (!brief) continue;
      await prisma.autopilotEvent.create({ data: { action: "trends", level: "info", message: brief.slice(0, 6000), channelId: channel.id } });
      made++;
    } catch (error) {
      // A skipped day only means yesterday's brief is used; not worth an alert.
      console.error(`Trend radar for ${channel.name} failed: ${errorMessage(error)}`);
    }
  }
  return made;
}

/** The channel's latest trend brief, if it is recent. */
export async function latestTrendBrief(channelId: string, now: Date = new Date()): Promise<string | null> {
  const event = await prisma.autopilotEvent.findFirst({
    where: { channelId, action: "trends", createdAt: { gte: new Date(now.getTime() - BRIEF_MAX_AGE_MS) } },
    orderBy: { createdAt: "desc" },
    select: { message: true },
  });
  return event?.message ?? null;
}
