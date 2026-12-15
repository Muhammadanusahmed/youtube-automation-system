import { ProjectStatus } from "@/generated/prisma/enums";
import { ensureCreatorSchema } from "@/lib/ensureSchema";
import { prisma } from "@/lib/prisma";
import { MomentsSchema } from "./clipContract";
import { fetchAudience, fetchVideoRetention, hasAnalyticsScope, type Audience, type VideoRetention } from "./monetization";
import { getChannelAccessToken } from "./youtube";

/**
 * What is working on a channel: every published video with its views per day and, when YouTube
 * Analytics is connected, how much of it people watch and how many subscribers it brought,
 * grouped by where the video came from (each clip creator, or the AI pipeline) and by length.
 * The studio's Insights page shows it, and the daily clip autopilot uses it to clip more from the
 * creators whose clips perform and less from those whose don't.
 */

/** Videos younger than this are still finding their audience; their views/day isn't comparable yet. */
export const MIN_AGE_MS = 48 * 60 * 60 * 1000;
const WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export interface InsightVideo {
  id: string;
  youtubeVideoId: string;
  title: string;
  source: string; // "AI video" or "Clip: <creator>"
  creatorId: string | null;
  lengthBucket: string;
  publishedAt: Date;
  views: number;
  viewsPerDay: number;
  likes: number | null;
  comments: number | null;
  avgViewedPct: number | null;
  subsGained: number | null;
  mature: boolean;
}

export interface InsightGroup {
  key: string;
  videos: number;
  avgViewsPerDay: number;
  avgViewedPct: number | null;
  subsGained: number;
}

export function lengthBucket(seconds: number | null): string {
  if (!seconds) return "unknown";
  if (seconds < 30) return "under 30s";
  if (seconds < 45) return "30-45s";
  if (seconds <= 60) return "45-60s";
  if (seconds <= 180) return "1-3 min";
  return "3 min+";
}

const round = (n: number) => Math.round(n * 10) / 10;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Group mature videos and rank the groups by average views per day. */
export function groupInsights(videos: InsightVideo[], by: (v: InsightVideo) => string): InsightGroup[] {
  const groups = new Map<string, InsightVideo[]>();
  for (const v of videos.filter((x) => x.mature)) groups.set(by(v), [...(groups.get(by(v)) ?? []), v]);
  return [...groups.entries()]
    .map(([key, list]) => {
      const pcts = list.map((v) => v.avgViewedPct).filter((p): p is number => p !== null);
      return {
        key,
        videos: list.length,
        avgViewsPerDay: round(avg(list.map((v) => v.viewsPerDay))),
        avgViewedPct: pcts.length ? Math.round(avg(pcts)) : null,
        subsGained: list.reduce((s, v) => s + (v.subsGained ?? 0), 0),
      };
    })
    .sort((a, b) => b.avgViewsPerDay - a.avgViewsPerDay);
}

/** Which creator each clip project came from, read from the clip jobs' moments. */
async function clipSources(channelId: string): Promise<Map<string, { creatorId: string | null; name: string; seconds: number }>> {
  await ensureCreatorSchema();
  const jobs = await prisma.clipJob.findMany({ where: { channelId }, select: { moments: true, creatorId: true, creator: { select: { name: true } } } });
  const map = new Map<string, { creatorId: string | null; name: string; seconds: number }>();
  for (const job of jobs) {
    const moments = MomentsSchema.safeParse(job.moments);
    for (const m of moments.success ? moments.data : []) {
      if (m.projectId) map.set(m.projectId, { creatorId: job.creatorId, name: job.creator?.name ?? "own video", seconds: m.end - m.start });
    }
  }
  return map;
}

export async function channelInsights(channelId: string, now: Date = new Date(), retention?: VideoRetention[]) {
  const projects = await prisma.videoProject.findMany({
    where: {
      channelId,
      status: ProjectStatus.PUBLISHED,
      youtubeVideoId: { not: null },
      youtubeLocked: false,
      publishedAt: { gte: new Date(now.getTime() - WINDOW_MS) },
    },
    orderBy: { publishedAt: "desc" },
    select: {
      id: true,
      title: true,
      topic: true,
      youtubeVideoId: true,
      publishedAt: true,
      scheduledFor: true,
      viewCount: true,
      likeCount: true,
      commentCount: true,
      scenes: { select: { durationSeconds: true } },
    },
  });
  const sources = await clipSources(channelId);
  const byVideo = new Map((retention ?? []).map((r) => [r.videoId, r]));
  const videos: InsightVideo[] = projects.map((p) => {
    // A scheduled video only starts collecting views at its slot.
    const liveAt = p.scheduledFor && p.scheduledFor > p.publishedAt! ? p.scheduledFor : p.publishedAt!;
    const age = Math.max(0, now.getTime() - liveAt.getTime());
    const views = p.viewCount ?? 0;
    const clip = sources.get(p.id);
    const seconds = clip?.seconds ?? (p.scenes.length ? p.scenes.reduce((s, x) => s + x.durationSeconds, 0) : null);
    const r = byVideo.get(p.youtubeVideoId!);
    return {
      id: p.id,
      youtubeVideoId: p.youtubeVideoId!,
      title: p.title ?? p.topic,
      source: clip ? `Clip: ${clip.name}` : "AI video",
      creatorId: clip?.creatorId ?? null,
      lengthBucket: lengthBucket(seconds),
      publishedAt: liveAt,
      views,
      viewsPerDay: round(views / Math.max(1, age / 86_400_000)),
      likes: p.likeCount,
      comments: p.commentCount,
      avgViewedPct: r?.avgViewedPct ?? null,
      subsGained: r?.subsGained ?? null,
      mature: age >= MIN_AGE_MS,
    };
  });
  return {
    videos,
    bySource: groupInsights(videos, (v) => v.source),
    byLength: groupInsights(videos, (v) => v.lengthBucket),
  };
}

/** The Insights page: the numbers plus YouTube Analytics retention when the channel granted it. */
export async function loadChannelInsights(channelId: string, now: Date = new Date()) {
  const channel = await prisma.channel.findUnique({
    where: { id: channelId },
    select: { id: true, name: true, oauthRefreshTokenEnc: true, oauthScopes: true, performanceNotes: true, performanceNotesAt: true, mastermindNotes: true },
  });
  if (!channel) return null;
  let retention: VideoRetention[] | undefined;
  let retentionNote: string | null = null;
  if (!channel.oauthRefreshTokenEnc) retentionNote = "Connect this channel to YouTube to see retention.";
  else if (!hasAnalyticsScope(channel)) retentionNote = "Reconnect YouTube on the channel page to allow Analytics; then watch %, subscribers per video and your audience show here.";
  let audience: Audience | null = null;
  if (!retentionNote) {
    const token = await getChannelAccessToken(channel);
    [retention, audience] = await Promise.all([
      fetchVideoRetention(token, now).catch((error) => {
        retentionNote = `YouTube Analytics didn't answer: ${error instanceof Error ? error.message : String(error)}`;
        return undefined;
      }),
      fetchAudience(token, now).catch(() => null),
    ]);
  }
  return { channel, retentionNote, audience, ...(await channelInsights(channelId, now, retention)) };
}

/**
 * How many clips to cut from a creator's next video: more for creators whose clips beat the
 * channel's typical clip, fewer for those whose don't. Needs 3 mature clips to judge.
 */
export function clipsForCreator(groups: InsightGroup[], creatorName: string, base: number): number {
  const clips = groups.filter((g) => g.key.startsWith("Clip: "));
  const mine = clips.find((g) => g.key === `Clip: ${creatorName}`);
  if (!mine || mine.videos < 3 || clips.length < 2) return base;
  const sorted = clips.map((g) => g.avgViewsPerDay).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (mine.avgViewsPerDay >= median * 1.5) return base + 1;
  if (mine.avgViewsPerDay <= median * 0.5) return Math.max(1, base - 1);
  return base;
}
