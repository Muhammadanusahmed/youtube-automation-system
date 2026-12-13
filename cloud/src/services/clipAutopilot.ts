import { ClipJobStatus } from "@/generated/prisma/enums";
import { ensureCreatorSchema } from "@/lib/ensureSchema";
import { errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { createClipJob, renderClipJob, updateMoments } from "./clipJobs";
import { channelInsights, clipsForCreator } from "./insights";
import { listChannelUploads, type ResearchVideo } from "./videoResearch";

/**
 * Daily clips from approved creators (ClipCreator.autoClip): once a day per creator, take their
 * best new upload, let Gemini find its moments, keep the strongest few and start the clip worker.
 * Finished clips become rendered Shorts in the channel's next free posting slots (see
 * clipJobs.ts), and auto-publish uploads them with YouTube scheduling.
 */

/** Each creator is checked at most this often. */
export const CREATOR_CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000;
/** Only uploads this recent are clipped: fresh videos ride the topic's current demand. */
export const FRESH_UPLOAD_MS = 7 * 24 * 60 * 60 * 1000;
/** Shorter sources rarely hold a moment that stands on its own. */
export const MIN_SOURCE_SECONDS = 180;
/** Clips cut from each source video. */
export const CLIPS_PER_VIDEO = 2;
/** Moments below this Gemini score aren't worth a slot. */
export const MIN_MOMENT_SCORE = 55;
/** Don't queue more while this many clips wait for their slot on the channel. */
export const MAX_WAITING_CLIPS = 6;

/** Best fresh, long-enough upload not clipped yet, by views per hour since it went up. */
export function pickSourceVideo(videos: ResearchVideo[], alreadyClipped: Set<string>, now: Date): ResearchVideo | null {
  const fresh = videos.filter((v) => {
    const at = v.publishedAt ? Date.parse(v.publishedAt) : NaN;
    return (
      !alreadyClipped.has(v.id) &&
      Number.isFinite(at) &&
      now.getTime() - at <= FRESH_UPLOAD_MS &&
      (v.durationSeconds ?? 0) >= MIN_SOURCE_SECONDS
    );
  });
  const velocity = (v: ResearchVideo) => (v.views ?? 0) / Math.max(1, (now.getTime() - Date.parse(v.publishedAt!)) / 3_600_000);
  return fresh.sort((a, b) => velocity(b) - velocity(a))[0] ?? null;
}

/** The ids of the strongest moments, best first, at most `count`. */
export function pickMoments(moments: Array<{ id: string; score: number }>, count = CLIPS_PER_VIDEO): string[] {
  return [...moments]
    .filter((m) => m.score >= MIN_MOMENT_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((m) => m.id);
}

export type AutoClipResult = { action: "clipped" | "skipped" | "error"; message: string; channelId: string } | null;

/** One step: the next creator due a check. Null when no creator is due. */
export async function autoClipStep(now: Date = new Date()): Promise<AutoClipResult> {
  await ensureCreatorSchema();
  const creator = await prisma.clipCreator.findFirst({
    where: {
      active: true,
      autoClip: true,
      channel: { isActive: true },
      OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now.getTime() - CREATOR_CHECK_INTERVAL_MS) } }],
    },
    orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
    include: { channel: { select: { id: true, name: true } } },
  });
  if (!creator) return null;
  // Claimed first, so a failing creator is retried tomorrow instead of on every step.
  await prisma.clipCreator.update({ where: { id: creator.id }, data: { lastCheckedAt: now } });
  const channelId = creator.channelId;
  const who = `${creator.name} → ${creator.channel.name}`;

  try {
    const waiting = await prisma.videoProject.count({
      where: { channelId, status: "RENDERED", youtubeVideoId: null, topic: { startsWith: "Clip from" } },
    });
    if (waiting >= MAX_WAITING_CLIPS) {
      return { action: "skipped", message: `${who}: ${waiting} clips already wait for a slot; not clipping more today.`, channelId };
    }
    const uploads = await listChannelUploads(creator.youtubeChannelId, 15);
    const done = await prisma.clipJob.findMany({ where: { channelId, videoId: { in: uploads.map((v) => v.id) } }, select: { videoId: true } });
    const source = pickSourceVideo(uploads, new Set(done.map((d) => d.videoId)), now);
    if (!source) return { action: "skipped", message: `${who}: no new upload of 3+ minutes from the last 7 days to clip.`, channelId };

    const job = await createClipJob(
      { channelId, videoId: source.id, count: 5, maxSeconds: 60, layout: "crop", burnCaptions: true, confirmRights: true },
      { autoCreated: true },
    );
    const moments = job.moments as Array<{ id: string; start: number; end: number; title: string; score: number }>;
    // Creators whose clips beat the channel's typical clip get an extra clip; weak ones get fewer.
    const { bySource } = await channelInsights(channelId, now).catch(() => ({ bySource: [] }));
    const keep = new Set(pickMoments(moments, clipsForCreator(bySource, creator.name, CLIPS_PER_VIDEO)));
    if (keep.size === 0) {
      await prisma.clipJob.update({ where: { id: job.id }, data: { status: ClipJobStatus.DONE, lastError: "No moment scored high enough to post." } });
      return { action: "skipped", message: `${who}: "${source.title}" had no moment strong enough to post.`, channelId };
    }
    await updateMoments(job.id, moments.map((m) => ({ id: m.id, start: m.start, end: m.end, title: m.title, selected: keep.has(m.id) })));
    await renderClipJob(job.id);
    return { action: "clipped", message: `${who}: clipping ${keep.size} moment${keep.size === 1 ? "" : "s"} of "${source.title}".`, channelId };
  } catch (error) {
    return { action: "error", message: `${who}: auto-clip failed: ${errorMessage(error)}`, channelId };
  }
}
