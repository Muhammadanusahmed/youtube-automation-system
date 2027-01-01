import { MediaResolution } from "@google/genai";
import { z } from "zod";
import { AiClipStatus } from "@/generated/prisma/enums";
import { optionalEnv } from "@/lib/env";
import { errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { FOOTAGE_ENGINE, FOOTAGE_EVENT_TYPE, type FootageSpec } from "./footageContract";
import { generateGeminiJson, parseJsonText, type GeminiClient } from "./gemini";
import { footageHint, isGameWorld, mergeSources } from "./gameFootage";
import { dispatchRepositoryEvent } from "./renderDispatcher";
import { listChannelUploads, searchCreativeCommons, type ResearchVideo } from "./videoResearch";

/**
 * Real footage first. For a scripted video, before any image is made:
 *
 *   1. Find videos on the topic we may use: uploads of creators who gave this channel permission
 *      (Clips → Creators), then YouTube videos licensed Creative Commons (CC BY).
 *   2. Gemini watches them (one long source preferred, up to three) and picks, for each scene,
 *      the section whose picture fits the narration.
 *   3. Each matched scene is queued for the footage worker (GitHub Actions), which cuts the
 *      section, reframes it and uploads it as the scene's clip. Our narration plays over it.
 *
 * Scenes with no fitting footage fall through to the normal fill: stock video, then AI images.
 */

const DAY = 86_400_000;
export const MAX_SOURCES = 3;
/** Shorter videos rarely hold several usable shots; longer ones cost too much for Gemini to watch. */
export const MIN_SOURCE_SECONDS = 45;
export const MAX_SOURCE_SECONDS = 40 * 60;
const MAX_TOTAL_SECONDS = 60 * 60;
/** Matches Gemini rates below this are left to stock footage. */
export const MIN_FIT = 50;

const STOPWORDS = new Set(
  "the a an and or of to in on for with vs versus how what why when where which who is are was were be it its this that your you we our my from at by as into about new every all can will just".split(" "),
);

export function keywords(text: string): string[] {
  return [...new Set(text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOPWORDS.has(w)))];
}

/** How many of the topic's words a video's title and tags share. */
export function topicScore(topic: string, video: Pick<ResearchVideo, "title" | "tags">): number {
  const have = new Set(keywords(`${video.title} ${video.tags.join(" ")}`));
  return keywords(topic).filter((w) => have.has(w)).length;
}

export interface FootageSource {
  video: ResearchVideo;
  license: FootageSpec["license"];
  credit: string;
}

const usable = (v: ResearchVideo) => (v.durationSeconds ?? 0) >= MIN_SOURCE_SECONDS && (v.durationSeconds ?? 0) <= MAX_SOURCE_SECONDS;

/** Up to three sources: permitted creators' best-matching uploads first, then Creative Commons videos. */
export function chooseSources(permitted: FootageSource[], creativeCommons: FootageSource[], topic: string): FootageSource[] {
  const need = Math.min(2, keywords(topic).length);
  const ranked = [
    ...permitted
      .filter((s) => usable(s.video) && topicScore(topic, s.video) >= need)
      .sort((a, b) => topicScore(topic, b.video) - topicScore(topic, a.video) || (b.video.durationSeconds ?? 0) - (a.video.durationSeconds ?? 0)),
    ...creativeCommons.filter((s) => usable(s.video) && topicScore(topic, s.video) >= 1),
  ];
  const out: FootageSource[] = [];
  let total = 0;
  for (const s of ranked) {
    if (out.some((o) => o.video.id === s.video.id)) continue;
    if (total + (s.video.durationSeconds ?? 0) > MAX_TOTAL_SECONDS) continue;
    out.push(s);
    total += s.video.durationSeconds ?? 0;
    if (out.length === MAX_SOURCES) break;
  }
  // The longest first: Gemini is told to take most shots from the first video, for a consistent look.
  return out.sort((a, b) => (b.video.durationSeconds ?? 0) - (a.video.durationSeconds ?? 0));
}

export async function findFootageSources(channel: { id: string; youtubeChannelId: string | null }, topic: string, now: Date): Promise<FootageSource[]> {
  const creators = await prisma.clipCreator.findMany({ where: { channelId: channel.id, active: true }, take: 6 });
  const permitted: FootageSource[] = [];
  for (const creator of creators) {
    const uploads = await listChannelUploads(creator.youtubeChannelId, 15).catch(() => []);
    permitted.push(...uploads.map((video) => ({ video, license: "permission" as const, credit: `${creator.name} (${creator.url})` })));
  }
  const cc = await searchCreativeCommons(topic, { publishedAfter: new Date(now.getTime() - 365 * DAY), limit: 15 }).catch(() => []);
  const creativeCommons = cc
    .filter((v) => v.channelId !== channel.youtubeChannelId)
    .map((video) => ({
      video,
      license: "cc-by" as const,
      credit: `${video.channel || "Unknown creator"} (https://www.youtube.com/channel/${video.channelId ?? ""})`,
    }));
  return chooseSources(permitted, creativeCommons, topic);
}

export interface SceneForFootage {
  id: string;
  sceneIndex: number;
  narrationText: string;
  visualPrompt: string | null;
  durationSeconds: number;
}

const MatchSchema = z.object({
  scenes: z.array(
    z.object({
      scene: z.number(),
      video: z.number(),
      start: z.number(),
      end: z.number(),
      focusX: z.number().optional(),
      fit: z.number(),
    }),
  ),
});

const MATCH_SCHEMA = {
  type: "object",
  properties: {
    scenes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          scene: { type: "number", description: "The scene's number from the list." },
          video: { type: "number", description: "Which attached video, 1-based." },
          start: { type: "number", description: "Start of the section, seconds into that video." },
          end: { type: "number", description: "End of the section, seconds into that video." },
          focusX: { type: "number", description: "Where the main subject sits horizontally, 0 (left) to 1 (right), for a vertical crop." },
          fit: { type: "number", description: "0-100: how well the picture matches the scene. Below 50 means nothing fits." },
        },
        required: ["scene", "video", "start", "end", "fit"],
      },
    },
  },
  required: ["scenes"],
};

const SYSTEM = [
  "You are a video editor for a faceless YouTube channel. Our narrator's voice plays over footage from the attached videos.",
  "For each scene, pick the section of ONE attached video whose picture best shows what the narration says.",
  "Take most sections from video 1 so the video looks consistent; use the others only when video 1 has nothing that fits.",
  "Never use the same seconds twice. Avoid sections with someone talking to the camera, big on-screen text, logos, watermarks, black frames or menus.",
  "A section should last about as long as the scene. If nothing fits a scene, still answer with fit below 50.",
].join("\n");

export interface FootageMatch {
  sceneId: string;
  spec: FootageSpec;
}

/** Turn Gemini's answer into specs, dropping anything outside the videos or too short to use. */
export function normalizeMatches(raw: z.infer<typeof MatchSchema>, scenes: SceneForFootage[], sources: FootageSource[], minFit = MIN_FIT): FootageMatch[] {
  const used = new Map<string, Array<[number, number]>>();
  const out: FootageMatch[] = [];
  for (const m of [...raw.scenes].sort((a, b) => b.fit - a.fit)) {
    const scene = scenes.find((s) => s.sceneIndex + 1 === Math.round(m.scene));
    const source = sources[Math.round(m.video) - 1];
    if (!scene || !source || m.fit < minFit || out.some((o) => o.sceneId === scene.id)) continue;
    const duration = source.video.durationSeconds ?? 0;
    const start = Math.max(0, Math.min(m.start, duration));
    const want = Math.max(3, Math.min(20, scene.durationSeconds + 0.5));
    const end = Math.min(duration, Math.max(start + 2, Math.min(m.end, start + want)));
    if (end - start < 2) continue;
    const ranges = used.get(source.video.id) ?? [];
    if (ranges.some(([a, b]) => start < b && end > a)) continue;
    used.set(source.video.id, [...ranges, [start, end]]);
    out.push({
      sceneId: scene.id,
      spec: {
        videoId: source.video.id,
        start: Math.round(start * 100) / 100,
        end: Math.round(end * 100) / 100,
        focusX: Math.max(0, Math.min(1, m.focusX ?? 0.5)),
        credit: source.credit.slice(0, 300),
        license: source.license,
      },
    });
  }
  return out;
}

/** Game channels: any gameplay beats a real-world clip, so a loosely fitting gameplay shot is still used. */
export const GAME_MIN_FIT = 30;
const GAME_RULE =
  "This is a video game channel and these are gameplay videos: give EVERY scene a section. If nothing shows the scene's exact subject, pick the closest gameplay shot (driving, the city, action, the character) with fit 30-49 instead of leaving it out. Cut to a new shot for every scene; never reuse seconds.";

export async function matchScenesToFootage(scenes: SceneForFootage[], sources: FootageSource[], client?: GeminiClient, options: { game?: boolean } = {}): Promise<FootageMatch[]> {
  const videos = sources.map((s, i) => `Video ${i + 1}: "${s.video.title}" (${Math.round(s.video.durationSeconds ?? 0)}s)`).join("\n");
  const list = scenes
    .map((s) => `Scene ${s.sceneIndex + 1} (${Math.round(s.durationSeconds) || 5}s): ${s.narrationText.trim()}${s.visualPrompt ? ` [picture idea: ${s.visualPrompt.trim().slice(0, 200)}]` : ""}`)
    .join("\n");
  const { value } = await generateGeminiJson({
    task: "Matching footage to scenes",
    systemInstruction: options.game ? `${SYSTEM}\n${GAME_RULE}` : SYSTEM,
    prompt: `Attached videos, in order:\n${videos}\n\nOur scenes:\n${list}`,
    parts: sources.map((s) => ({ fileData: { fileUri: `https://www.youtube.com/watch?v=${s.video.id}`, mimeType: "video/*" } })),
    config: { mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW },
    responseJsonSchema: MATCH_SCHEMA,
    parse: (text) => MatchSchema.parse(parseJsonText(text)),
    client,
  });
  return normalizeMatches(value, scenes, sources, options.game ? GAME_MIN_FIT : MIN_FIT);
}

/** FOOTAGE_WORKER=local: the footage worker runs on the operator's computer (home internet, browser cookies), so GitHub isn't started. */
export function localFootageWorker(): boolean {
  return optionalEnv("FOOTAGE_WORKER", "github") === "local";
}

/** Real footage is tried first unless FOOTAGE_FIRST=off (it needs Gemini to watch the sources). */
export function footageEnabled(): boolean {
  return optionalEnv("FOOTAGE_FIRST", "on") !== "off" && Boolean(optionalEnv("GEMINI_API_KEY"));
}

/** A scripted video whose scenes haven't been through the footage planner, and have no visual yet. */
type FootageScene = { locked: boolean; imageUrl: string | null; videoClipUrl: string | null; aiClipEngine?: string | null; aiClipStatus?: string | null };

/**
 * An empty scene the footage planner should look at: never planned, or footage the quality check
 * threw out (engine FOOTAGE, status cleared) or a line it split in two, which need a new section.
 */
export function wantsFootage(s: FootageScene): boolean {
  if (s.locked || s.imageUrl || s.videoClipUrl) return false;
  return !s.aiClipEngine || (s.aiClipEngine === FOOTAGE_ENGINE && !s.aiClipStatus);
}

/** Each plan leaves every scene it looked at queued or marked "no footage", so it never loops. */
export function needsFootagePlan(scenes: FootageScene[]): boolean {
  return scenes.some(wantsFootage);
}

export interface FootagePlan {
  sources: number;
  matched: number;
  scenes: number;
  note: string;
}

/** Plan footage for a scripted video's empty scenes; each scene ends up queued or marked "no footage". */
export async function planFootage(projectId: string, now: Date = new Date(), client?: GeminiClient): Promise<FootagePlan> {
  const project = await prisma.videoProject.findUniqueOrThrow({
    where: { id: projectId },
    select: {
      topic: true,
      title: true,
      channel: { select: { id: true, youtubeChannelId: true, niche: true } },
      scenes: {
        orderBy: { sceneIndex: "asc" },
        select: { id: true, sceneIndex: true, narrationText: true, visualPrompt: true, durationSeconds: true, locked: true, imageUrl: true, videoClipUrl: true, aiClipEngine: true, aiClipStatus: true },
      },
    },
  });
  const open = project.scenes.filter(wantsFootage);
  const markNone = async (ids: string[], why: string) => {
    if (!ids.length) return;
    await prisma.scene.updateMany({
      where: { id: { in: ids } },
      data: { aiClipEngine: FOOTAGE_ENGINE, aiClipStatus: AiClipStatus.FAILED, aiClipError: why.slice(0, 2000), aiClipUpdatedAt: now },
    });
  };
  if (!open.length) return { sources: 0, matched: 0, scenes: 0, note: "no empty scenes" };

  let sources: FootageSource[] = [];
  let matches: FootageMatch[] = [];
  try {
    // The topic planner may already have chosen gameplay for this video (game channels, see gameFootage.ts).
    const hinted = await footageHint(projectId).catch(() => [] as FootageSource[]);
    const searched = hinted.length >= MAX_SOURCES ? [] : await findFootageSources(project.channel, project.title?.trim() || project.topic, now);
    sources = mergeSources(hinted, searched);
    if (sources.length) matches = await matchScenesToFootage(open, sources, client, { game: await isGameWorld(project.channel, now) });
  } catch (error) {
    await markNone(open.map((s) => s.id), `Footage search failed: ${errorMessage(error)}`);
    return { sources: sources.length, matched: 0, scenes: open.length, note: `footage search failed (${errorMessage(error).slice(0, 160)}); using stock footage` };
  }
  if (!sources.length) {
    await markNone(open.map((s) => s.id), "No footage we may use (permitted creators or Creative Commons) was found for this topic.");
    return { sources: 0, matched: 0, scenes: open.length, note: "no usable footage on this topic; using stock footage" };
  }

  for (const m of matches) {
    await prisma.scene.update({
      where: { id: m.sceneId },
      data: { aiClipEngine: FOOTAGE_ENGINE, aiClipStatus: AiClipStatus.QUEUED, aiClipPrompt: JSON.stringify(m.spec), aiClipError: null, aiClipUpdatedAt: now, aiClipRequestId: null },
    });
  }
  await markNone(
    open.filter((s) => !matches.some((m) => m.sceneId === s.id)).map((s) => s.id),
    "None of the footage fit this scene.",
  );
  if (matches.length && !localFootageWorker()) await dispatchRepositoryEvent(FOOTAGE_EVENT_TYPE, {}).catch((error) => console.error("Footage worker dispatch failed", error));
  return {
    sources: sources.length,
    matched: matches.length,
    scenes: open.length,
    note: `${matches.length} of ${open.length} scenes get real footage from ${sources.length} video${sources.length === 1 ? "" : "s"}`,
  };
}

export const FOOTAGE_NUDGE_HEARTBEAT = "FOOTAGE_DISPATCH";
const NUDGE_EVERY_MS = 20 * 60 * 1000;

/** Footage waiting with no worker on it (a dispatch got lost): start the worker again, at most every 20 minutes. */
export async function nudgeFootageWorker(now: Date = new Date()): Promise<boolean> {
  if (localFootageWorker()) return false; // the operator's computer polls on its own schedule
  const waiting = await prisma.scene.count({
    where: { aiClipEngine: FOOTAGE_ENGINE, aiClipStatus: AiClipStatus.QUEUED, aiClipUpdatedAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) } },
  });
  if (!waiting) return false;
  const beat = await prisma.workerHeartbeat.findUnique({ where: { engine: FOOTAGE_NUDGE_HEARTBEAT } });
  if (beat && now.getTime() - beat.seenAt.getTime() < NUDGE_EVERY_MS) return false;
  await prisma.workerHeartbeat.upsert({ where: { engine: FOOTAGE_NUDGE_HEARTBEAT }, create: { engine: FOOTAGE_NUDGE_HEARTBEAT, seenAt: now }, update: { seenAt: now } });
  await dispatchRepositoryEvent(FOOTAGE_EVENT_TYPE, {});
  return true;
}
