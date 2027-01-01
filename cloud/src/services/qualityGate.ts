import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { ProjectStatus } from "@/generated/prisma/enums";
import { optionalEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { generateGeminiJson, parseJsonText, sanitizeSchema, uploadGeminiFile, type GeminiClient } from "./gemini";
import { mergePlan, readPlan } from "./scenePlan";
import { estimateSpeechSeconds } from "./scriptGenerator";
import { FPS, INTRO_FRAMES, sceneFrames } from "../../remotion/timeline";

/**
 * The quality gate for autopilot videos (QUALITY_GATE, on unless "off"):
 *
 *   before render  every scene must be a real video clip (no picture), no clip twice in the video,
 *                  and Gemini looks at each clip's frame next to its narration; a clip that doesn't
 *                  fit is thrown out and the scene finds another.
 *   after render   Gemini watches the finished video (picture, sound, captions, editing) and scores
 *                  it 0-100. At QUALITY_MIN_SCORE (default 70) or more it may be published; below,
 *                  the scenes it names get new clips and the video renders again, at most
 *                  MAX_QUALITY_ROUNDS times. A scene whose one long clip drags is split instead:
 *                  its line is spoken over two different clips (videos start with one clip per
 *                  line; only a line the review says drags gets two). A video that still fails is kept for the operator and
 *                  never published automatically.
 */

export const MAX_QUALITY_ROUNDS = 3;
/** A clip whose frame fits its narration less than this (0-100) is replaced before render. */
export const MIN_SCENE_FIT = 40;
const MAX_REVIEW_BYTES = 300 * 1024 * 1024;
const INLINE_LIMIT = 18 * 1024 * 1024;

const asJson = (value: unknown) => value as Prisma.InputJsonValue;

export function qualityGateEnabled(): boolean {
  return optionalEnv("QUALITY_GATE", "on") !== "off";
}

export function qualityMinScore(): number {
  const n = Number(optionalEnv("QUALITY_MIN_SCORE", "70"));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 70;
}

/** The gate covers autopilot videos only; the operator's own videos publish as before. */
export function qualityGateApplies(project: { autopilot: boolean; qualityScore?: number | null }): boolean {
  return qualityGateEnabled() && project.autopilot && (project.qualityScore ?? -1) < qualityMinScore();
}

// ─────────────────────────────────────────────────────────────
// Before render
// ─────────────────────────────────────────────────────────────

export interface PrecheckScene {
  id: string;
  sceneIndex: number;
  locked: boolean;
  narrationText: string;
  imageUrl: string | null;
  videoClipUrl: string | null;
  clipKey?: string | null;
  plan?: unknown;
}

/** Scenes whose current clip hasn't been through the pre-render check. */
export function scenesToPrecheck<S extends PrecheckScene>(scenes: S[]): S[] {
  return scenes.filter((s) => !s.locked && (!s.videoClipUrl || readPlan(s.plan).prechecked !== s.videoClipUrl));
}

/** Free checks: a picture instead of a clip, or the same clip twice in the video. */
export function ruleProblems(scenes: PrecheckScene[]): Array<{ sceneId: string; reason: string }> {
  const problems: Array<{ sceneId: string; reason: string }> = [];
  const seen = new Map<string, number>();
  for (const s of [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex)) {
    if (s.locked) continue;
    if (!s.videoClipUrl) {
      problems.push({ sceneId: s.id, reason: "a still picture, not a video clip" });
      continue;
    }
    const key = s.clipKey || s.videoClipUrl;
    if (seen.has(key)) problems.push({ sceneId: s.id, reason: `the same clip as scene ${seen.get(key)! + 1}` });
    else seen.set(key, s.sceneIndex);
  }
  return problems;
}

const FitSchema = z.object({
  scenes: z.array(z.object({ index: z.number().int(), fit: z.number().min(0).max(100), reason: z.string() })),
});

async function fetchImage(url: string): Promise<{ data: string; mimeType: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0];
    if (!res.ok || !type.startsWith("image/")) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length > 4_000_000 ? null : { data: bytes.toString("base64"), mimeType: type };
  } catch {
    return null;
  }
}

/** Gemini rates how well each clip's frame fits its narration. Scenes without a frame are left out. */
export async function rateSceneFit(
  topic: string,
  scenes: Array<{ index: number; narration: string; frameUrl: string | null }>,
  options: { client?: GeminiClient } = {},
): Promise<Map<number, { fit: number; reason: string }>> {
  const parts: unknown[] = [];
  const asked: number[] = [];
  for (const s of scenes) {
    if (!s.frameUrl) continue;
    const image = await fetchImage(s.frameUrl);
    if (!image) continue;
    parts.push({ text: `Scene ${s.index}: "${s.narration}"` }, { inlineData: image });
    asked.push(s.index);
  }
  const out = new Map<number, { fit: number; reason: string }>();
  if (!asked.length) return out;
  const { value } = await generateGeminiJson({
    task: "Clip check",
    systemInstruction: "You are a strict video editor checking that each stock clip matches what the narrator says over it.",
    prompt: [
      `Video topic: ${topic}`,
      `Above is one frame of each scene's clip with the narration spoken over it (scenes ${asked.join(", ")}).`,
      "For each scene, rate 0-100 how well the clip fits the narration and the topic (100 = shows exactly that; 50 = loosely related but acceptable b-roll; under 40 = unrelated, misleading, wrong place or era, has a watermark, text or a logo, or is low quality).",
    ].join("\n"),
    parts,
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(FitSchema)),
    parse: (text) => FitSchema.parse(parseJsonText(text)),
    ...options,
  });
  for (const s of value.scenes) if (asked.includes(s.index)) out.set(s.index, { fit: s.fit, reason: s.reason });
  return out;
}

/** Throw a scene's clip out: it is never picked for that scene again and the fill finds another. */
function rejectClip(scene: { plan?: unknown; clipKey?: string | null; videoClipUrl: string | null }): Prisma.SceneUpdateInput {
  const plan = readPlan(scene.plan);
  const key = scene.clipKey || scene.videoClipUrl;
  return {
    imageUrl: null,
    videoClipUrl: null,
    clipKey: null,
    clipCredit: null,
    clipHasAudio: null,
    clipStartSeconds: null,
    sfxUrl: null,
    sfxLabel: null,
    sfxCredit: null,
    aiClipStatus: null,
    plan: asJson({ ...plan, rejected: [...new Set([...(plan.rejected ?? []), ...(key ? [key] : [])])].slice(-20), soundChecked: false, prechecked: undefined }),
  };
}

export interface PrecheckResult {
  replaced: Array<{ sceneIndex: number; reason: string }>;
  approved: number;
}

/** Pre-render check of one video: rules first, then Gemini's look at each new clip. */
export async function precheckProject(projectId: string, options: { client?: GeminiClient } = {}): Promise<PrecheckResult> {
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    select: { id: true, topic: true, title: true, scenes: { orderBy: { sceneIndex: "asc" } } },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${projectId} not found.`);
  const replaced: PrecheckResult["replaced"] = [];
  const byId = new Map(project.scenes.map((s) => [s.id, s]));

  for (const p of ruleProblems(project.scenes)) {
    const scene = byId.get(p.sceneId)!;
    await prisma.scene.update({ where: { id: scene.id }, data: rejectClip(scene) });
    replaced.push({ sceneIndex: scene.sceneIndex, reason: p.reason });
  }
  const bad = new Set(replaced.map((r) => r.sceneIndex));
  const toRate = scenesToPrecheck(project.scenes).filter((s) => s.videoClipUrl && !bad.has(s.sceneIndex));

  let ratings = new Map<number, { fit: number; reason: string }>();
  try {
    ratings = await rateSceneFit(
      project.title ?? project.topic,
      toRate.map((s) => ({ index: s.sceneIndex, narration: s.narrationText, frameUrl: s.imageUrl })),
      options,
    );
  } catch (error) {
    // The look is a bonus: if Gemini is down, the rules above and the review after render still apply.
    console.error("Clip check skipped", errorMessage(error));
  }
  let approved = 0;
  for (const s of toRate) {
    const rating = ratings.get(s.sceneIndex);
    if (rating && rating.fit < MIN_SCENE_FIT && (readPlan(s.plan).rejected?.length ?? 0) < 6) {
      await prisma.scene.update({ where: { id: s.id }, data: rejectClip(s) });
      replaced.push({ sceneIndex: s.sceneIndex, reason: `clip doesn't fit (${rating.fit}/100: ${rating.reason.slice(0, 120)})` });
    } else {
      await prisma.scene.update({ where: { id: s.id }, data: { plan: asJson(mergePlan(s.plan, { prechecked: s.videoClipUrl! })) } });
      approved++;
    }
  }
  if (replaced.length) {
    await prisma.videoProject.updateMany({ where: { id: projectId, status: ProjectStatus.ASSETS_READY }, data: { status: ProjectStatus.SCRIPTED } });
  }
  return { replaced, approved };
}

// ─────────────────────────────────────────────────────────────
// After render
// ─────────────────────────────────────────────────────────────

const ReviewSchema = z.object({
  score: z.number().min(0).max(100).describe("Overall quality 0-100 as a viewer would judge it."),
  summary: z.string().describe("One or two sentences on the video's quality."),
  problems: z.array(z.string()).describe("Concrete problems, worst first. Empty when there are none."),
  badScenes: z
    .array(
      z.object({
        index: z.number().int(),
        problem: z.string(),
        fix: z
          .enum(["new clip", "split"])
          .optional()
          .describe('"split" when one clip runs too long for its line so it drags or feels static (the line then gets two different clips); otherwise "new clip".'),
      }),
    )
    .describe("Scenes (by number from the list) whose clip, sound or edit must be replaced. Empty when none."),
});
export type Review = z.infer<typeof ReviewSchema>;

/** Where each scene starts and ends in the rendered video, for Gemini's review. */
export function sceneTimeline(scenes: Array<{ sceneIndex: number; durationSeconds: number; narrationText: string }>, branded: boolean): string[] {
  let frame = branded ? INTRO_FRAMES : 0;
  return [...scenes]
    .sort((a, b) => a.sceneIndex - b.sceneIndex)
    .map((s) => {
      const start = frame / FPS;
      frame += sceneFrames(s.durationSeconds);
      const t = (x: number) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
      return `Scene ${s.sceneIndex} (${t(start)}-${t(frame / FPS)}): "${s.narrationText.slice(0, 200)}"`;
    });
}

export async function reviewVideo(
  input: { bytes: Uint8Array; topic: string; timeline: string[] },
  options: { client?: GeminiClient } = {},
): Promise<Review> {
  let upload: Awaited<ReturnType<typeof uploadGeminiFile>> | null = null;
  try {
    let part: unknown;
    if (input.bytes.length <= INLINE_LIMIT || options.client) {
      part = { inlineData: { data: Buffer.from(input.bytes).toString("base64"), mimeType: "video/mp4" } };
    } else {
      upload = await uploadGeminiFile(input.bytes, "video/mp4");
      part = upload.part;
    }
    const { value } = await generateGeminiJson({
      task: "Video review",
      systemInstruction:
        "You are the final quality check of a YouTube channel that only posts videos made from real video footage. Be strict: a weak video is worse for the channel than no video.",
      prompt: [
        `Topic: ${input.topic}`,
        "Scenes:",
        ...input.timeline,
        "Watch and listen to the whole video and judge it as a viewer would: does every shot move (no still pictures), fit what is said, and look good (no watermarks, no unrelated or repeated shots)?",
        "Are the voice, sound effects and music clear and fitting (no wrong sounds, nothing too loud)? Are captions readable and in sync? Is the editing smooth (no glitches, black frames, frozen shots, jarring cuts)? Does the opening grab attention in 3 seconds?",
        "Does the picture change often enough to hold attention? If one clip stays on screen too long for its line and the scene drags, mark that scene's fix \"split\" (it gets two different clips); a clip that is wrong or ugly gets \"new clip\".",
        "Score 0-100 and list the scenes that must be redone.",
      ].join("\n"),
      parts: [part],
      responseJsonSchema: sanitizeSchema(z.toJSONSchema(ReviewSchema)),
      parse: (text) => ReviewSchema.parse(parseJsonText(text)),
      ...(upload ? { apiKeys: [upload.apiKey] } : {}),
      ...options,
    });
    return value;
  } finally {
    await upload?.remove();
  }
}

/** The next autopilot render waiting for its review. */
export async function findVideoToReview(now: Date = new Date()) {
  if (!qualityGateEnabled()) return null;
  return prisma.videoProject.findFirst({
    where: {
      autopilot: true,
      status: ProjectStatus.RENDERED,
      youtubeVideoId: null,
      renderedVideoUrl: { not: null },
      qualityScore: null,
      OR: [{ autopilotRetryAt: null }, { autopilotRetryAt: { lte: now } }],
    },
    orderBy: [{ scheduledFor: { sort: "asc", nulls: "last" } }, { renderFinishedAt: "asc" }],
    select: { id: true, channelId: true, title: true, topic: true },
  });
}

export interface ReviewOutcome {
  passed: boolean;
  score: number;
  redo: number[];
  gaveUp: boolean;
  summary: string;
}

/** Review a rendered autopilot video; on a fail, send its bad scenes back for new clips. */
export async function reviewRenderedProject(projectId: string, options: { client?: GeminiClient } = {}): Promise<ReviewOutcome> {
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    include: { channel: { select: { brandFrame: true } }, scenes: { orderBy: { sceneIndex: "asc" } } },
  });
  if (!project?.renderedVideoUrl) throw new PipelineError("NOT_FOUND", `Rendered video ${projectId} not found.`);

  let res: Response;
  try {
    res = await fetch(project.renderedVideoUrl, { signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new PipelineError("PROVIDER", `Could not download the render for review: ${errorMessage(error)}`, { cause: error });
  }
  if (!res.ok) throw new PipelineError("PROVIDER", `Could not download the render for review (${res.status}).`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_REVIEW_BYTES) throw new PipelineError("CONFLICT", "The render is too large for the review.");
  const bytes = new Uint8Array(await res.arrayBuffer());

  const review = await reviewVideo(
    { bytes, topic: project.title ?? project.topic, timeline: sceneTimeline(project.scenes, project.channel.brandFrame) },
    options,
  );
  const min = qualityMinScore();
  const score = Math.round(review.score);
  const notes = `${score}/100: ${review.summary}${review.problems.length ? ` Problems: ${review.problems.slice(0, 5).join("; ")}` : ""}`.slice(0, 2000);
  if (score >= min) {
    await prisma.videoProject.update({ where: { id: projectId }, data: { qualityScore: score, qualityNotes: notes } });
    return { passed: true, score, redo: [], gaveUp: false, summary: notes };
  }

  const rounds = project.qualityRounds + 1;
  const redo = [...new Set(review.badScenes.map((b) => b.index))].filter((i) => project.scenes.some((s) => s.sceneIndex === i && !s.locked));
  if (rounds > MAX_QUALITY_ROUNDS || !redo.length) {
    // Kept for the operator: it stays rendered, with its score, and is never published automatically.
    await prisma.videoProject.update({
      where: { id: projectId },
      data: {
        qualityScore: score,
        qualityRounds: rounds,
        qualityNotes: notes,
        lastError: `Not published: the quality check scored it ${score}/100 (needs ${min}). ${review.summary}`.slice(0, 2000),
      },
    });
    return { passed: false, score, redo: [], gaveUp: true, summary: notes };
  }
  const splitWanted = new Set(review.badScenes.filter((b) => b.fix === "split").map((b) => b.index));
  // Highest index first, so splitting a scene never moves one still waiting for its turn.
  for (const scene of project.scenes.filter((s) => redo.includes(s.sceneIndex)).sort((a, b) => b.sceneIndex - a.sceneIndex)) {
    if (splitWanted.has(scene.sceneIndex) && (await splitScene(scene, project.scenes))) continue;
    await prisma.scene.update({ where: { id: scene.id }, data: rejectClip(scene) });
  }
  await prisma.videoProject.update({
    where: { id: projectId },
    data: { status: ProjectStatus.SCRIPTED, qualityRounds: rounds, qualityNotes: notes, renderedVideoUrl: null, thumbnailUrl: null },
  });
  return { passed: false, score, redo, gaveUp: false, summary: notes };
}

/** Where to cut a line in two: at a comma or full stop near the middle, else at the middle word. */
export function splitNarration(text: string): [string, string] | null {
  const words = text.trim().split(/\s+/);
  if (words.length < 8) return null;
  const mid = words.length / 2;
  let best = -1;
  for (let i = 2; i <= words.length - 3; i++) {
    if (/[,;:.!?\u2014-]$/.test(words[i]) && (best < 0 || Math.abs(i + 1 - mid) < Math.abs(best + 1 - mid))) best = i;
  }
  const cut = best >= 0 && Math.abs(best + 1 - mid) <= words.length / 4 ? best + 1 : Math.round(mid);
  return [words.slice(0, cut).join(" "), words.slice(cut).join(" ")];
}

type SplittableScene = Prisma.SceneGetPayload<object>;

/**
 * Speak one scene's line over two clips: the first half keeps the clip, the second half becomes a
 * new scene that finds a clip of its own. Both get a new voiceover on the next fill.
 */
export async function splitScene(scene: SplittableScene, all: Array<{ id: string; sceneIndex: number }>): Promise<boolean> {
  const plan = readPlan(scene.plan);
  if (plan.split || scene.locked || scene.durationSeconds < 4) return false;
  const halves = splitNarration(scene.narrationText);
  if (!halves) return false;
  const later = all.filter((s) => s.sceneIndex > scene.sceneIndex).sort((a, b) => b.sceneIndex - a.sceneIndex);
  await prisma.$transaction(async (tx) => {
    // One at a time from the end: (projectId, sceneIndex) is unique.
    for (const s of later) await tx.scene.update({ where: { id: s.id }, data: { sceneIndex: s.sceneIndex + 1 } });
    const voice = { voiceAudioUrl: null, wordTimings: Prisma.DbNull };
    await tx.scene.update({
      where: { id: scene.id },
      data: { ...voice, narrationText: halves[0], durationSeconds: estimateSpeechSeconds(halves[0]), plan: asJson({ ...plan, split: true, prechecked: undefined }) },
    });
    await tx.scene.create({
      data: {
        projectId: scene.projectId,
        sceneIndex: scene.sceneIndex + 1,
        narrationText: halves[1],
        durationSeconds: estimateSpeechSeconds(halves[1]),
        visualPrompt: scene.visualPrompt,
        stockQuery: scene.stockQuery,
        visualSource: scene.visualSource,
        plan: asJson({ ...plan, split: true, prechecked: undefined, soundChecked: false, rejected: [...(plan.rejected ?? []), ...(scene.clipKey ? [scene.clipKey] : [])] }),
      },
    });
  });
  return true;
}
