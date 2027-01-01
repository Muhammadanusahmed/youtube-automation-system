import { createHash } from "node:crypto";
import { growthBrief } from "./growthGoal";
import { Prisma, type Scene } from "@/generated/prisma/client";
import { AiClipStatus, ProjectStatus, VisualSource } from "@/generated/prisma/enums";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { EDITABLE_STATUSES, RENDERABLE_STATUSES } from "@/lib/statuses";
import { uploadObject } from "@/lib/storage";
import { dispatchRenderWorkflow } from "./renderDispatcher";
import { estimateSpeechSeconds, generateScript } from "./scriptGenerator";
import { DEFAULT_VOICE, synthesizeSpeech } from "./ttsGenerator";
import { voiceForLanguage } from "@/lib/voices";
import { canvasFor, findStockVisual, generatePollinationsImage, stockConfigured } from "./visualFetcher";
import { footagePending } from "./footageContract";
import { channelWorld } from "./gameFootage";
import { aiClipAllowed } from "./aiClipBudget";
import { bannedClips, recordClipUse } from "./clipHistory";
import { flowWorkerStatus } from "./flowWorker";
import { mergePlan, readPlan, sceneQueries } from "./scenePlan";
import { rewriteNarration, rewriteSearchQueries } from "./sceneRewrite";
import { findSceneClip, type StockClip } from "./stockLibrary";

/**
 * Database-aware orchestration used by the studio's API routes (and later by the runner).
 * The provider services stay pure; this module owns status transitions and storage paths.
 */

const EDITABLE = [...EDITABLE_STATUSES];
const RENDERABLE = [...RENDERABLE_STATUSES];
/** States whose status follows scene completeness after an edit. */
const ASSET_TRACKED: ProjectStatus[] = [
  ProjectStatus.SCRIPTED,
  ProjectStatus.ASSETS_READY,
  ProjectStatus.RENDERED,
  ProjectStatus.FAILED,
];

type SceneAssets = Pick<Scene, "voiceAudioUrl" | "imageUrl" | "videoClipUrl" | "durationSeconds">;

/** A Pinterest search is queued or running, so the scene's visual is on its way. */
export function pinterestPending(scene: Partial<Pick<Scene, "aiClipEngine" | "aiClipStatus">>): boolean {
  return scene.aiClipEngine === "PINTEREST" && (scene.aiClipStatus === AiClipStatus.QUEUED || scene.aiClipStatus === AiClipStatus.RUNNING);
}

/** How long a scene waits for its generated (Google Flow) clip before it looks for real footage instead. */
export const GENERATE_WAIT_MS = 4 * 60 * 60 * 1000;
const GENERATE_RUNNING_WAIT_MS = 45 * 60 * 1000;

/** A generated clip was asked for this scene and may still arrive. */
export function generatingClip(scene: Partial<Pick<Scene, "aiClipEngine" | "aiClipStatus" | "aiClipUpdatedAt" | "videoClipUrl">>, now = Date.now()): boolean {
  if (scene.aiClipEngine !== "FLOW" || scene.videoClipUrl) return false;
  const since = now - (scene.aiClipUpdatedAt?.getTime() ?? 0);
  if (scene.aiClipStatus === AiClipStatus.RUNNING) return since < GENERATE_RUNNING_WAIT_MS;
  if (scene.aiClipStatus === AiClipStatus.QUEUED) return since < GENERATE_WAIT_MS;
  return false;
}

/** What fillSceneAssets would do for the scene; a pending Pinterest search needs no visual work. */
export function sceneNeedsFill(scene: SceneAssets & Partial<Pick<Scene, "aiClipEngine" | "aiClipStatus" | "aiClipUpdatedAt">>): boolean {
  if (!scene.voiceAudioUrl) return true;
  return !scene.imageUrl && !scene.videoClipUrl && !pinterestPending(scene) && !footagePending(scene) && !generatingClip(scene);
}

export function sceneHasAssets(scene: SceneAssets): boolean {
  return Boolean(scene.voiceAudioUrl && (scene.imageUrl || scene.videoClipUrl) && scene.durationSeconds > 0);
}

/** SCRIPTED until every scene has voice + visual, then ASSETS_READY. */
export function assetStatusFor(scenes: SceneAssets[]): ProjectStatus {
  return scenes.length > 0 && scenes.every(sceneHasAssets) ? ProjectStatus.ASSETS_READY : ProjectStatus.SCRIPTED;
}

function assertEditable(status: ProjectStatus) {
  if (!EDITABLE.includes(status)) {
    throw new PipelineError("CONFLICT", `The project is ${status}; scenes can't change until it leaves that state.`);
  }
}

function shortHash(...parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
}

const asJson = (value: unknown) => value as Prisma.InputJsonValue;

async function loadScene(sceneId: string) {
  const scene = await prisma.scene.findUnique({
    where: { id: sceneId },
    include: { project: { include: { channel: true } } },
  });
  if (!scene) throw new PipelineError("NOT_FOUND", `Scene ${sceneId} not found.`);
  assertEditable(scene.project.status);
  if (scene.locked) throw new PipelineError("LOCKED", `Scene ${scene.sceneIndex + 1} is locked. Unlock it to regenerate.`);
  return scene;
}

export async function refreshAssetStatus(projectId: string): Promise<void> {
  const scenes = await prisma.scene.findMany({
    where: { projectId },
    select: { voiceAudioUrl: true, imageUrl: true, videoClipUrl: true, durationSeconds: true },
  });
  await prisma.videoProject.updateMany({
    where: { id: projectId, status: { in: ASSET_TRACKED } },
    data: { status: assetStatusFor(scenes) },
  });
}

// ─────────────────────────────────────────────────────────────
// Script
// ─────────────────────────────────────────────────────────────

/** (Re)write the whole script with Gemini, replacing all scenes. Refused while any scene is locked. */
export async function generateProjectScript(projectId: string) {
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    include: { channel: true, scenes: { select: { locked: true } } },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${projectId} not found.`);
  assertEditable(project.status);
  if (project.scenes.some((s) => s.locked)) {
    throw new PipelineError("LOCKED", "Unlock every scene before regenerating the whole script.");
  }

  const recent = await prisma.videoProject.findMany({
    where: { channelId: project.channelId, id: { not: project.id }, title: { not: null } },
    orderBy: { createdAt: "desc" },
    take: 15,
    select: { title: true },
  });
  const result = await generateScript({
    today: new Date().toISOString().slice(0, 10),
    recentTitles: recent.map((p) => p.title!).filter(Boolean),
    world: await channelWorld(project.channel),
    topic: project.topic,
    niche: project.channel.niche,
    format: project.format,
    language: project.channel.language,
    targetAudience: project.channel.targetAudience,
    channelPrompt: [
      project.channel.defaultScriptPrompt,
      // The host is a fixed character (also a Google Flow character): scripts must never re-imagine them.
      project.channel.mascotName && project.channel.mascotLook
        ? `The channel's host is ${project.channel.mascotName}: ${project.channel.mascotLook} Whenever ${project.channel.mascotName} appears in narration or image prompts, it is exactly this character, never a person or another animal.`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n") || null,
    performanceNotes: project.channel.learnFromAnalytics ? project.channel.performanceNotes : null,
    growth: growthBrief("script", project.channel.growthGoal, project.channel.mastermind ? project.channel.mastermindNotes : null),
    // Flow-only Shorts: hook + 2 sections + CTA = 4 Flow clips per video, so the monthly credits stretch further.
    maxSections: project.channel.flowOnly && project.format === "SHORT" ? FLOW_ONLY_SECTIONS : undefined,
  });

  return prisma.$transaction(async (tx) => {
    // Re-check under the transaction: a render may have been dispatched while Gemini was writing.
    const claimed = await tx.videoProject.updateMany({
      where: { id: projectId, status: { in: EDITABLE } },
      data: {
        script: asJson(result.stored),
        title: result.script.title,
        description: result.script.description,
        tags: result.script.tags,
        status: ProjectStatus.SCRIPTED,
        lastError: null,
      },
    });
    if (claimed.count === 0) throw new PipelineError("CONFLICT", "The project changed state while the script was generating.");
    await tx.scene.deleteMany({ where: { projectId } });
    await tx.scene.createMany({
      data: result.scenes.map((s) => ({
        projectId,
        sceneIndex: s.sceneIndex,
        narrationText: s.narration,
        visualPrompt: s.imagePrompt,
        stockQuery: s.stockQuery,
        plan: asJson(s.plan),
        visualSource: VisualSource.POLLINATIONS,
        durationSeconds: s.estimatedSeconds,
      })),
    });
    return tx.videoProject.findUniqueOrThrow({
      where: { id: projectId },
      include: { scenes: { orderBy: { sceneIndex: "asc" } } },
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Scene audio
// ─────────────────────────────────────────────────────────────

/** Save edited narration without re-voicing it; the stale audio is dropped so it can't be rendered. */
export async function updateSceneNarration(sceneId: string, narrationText: string) {
  const scene = await loadScene(sceneId);
  const text = narrationText.trim();
  if (!text) throw new PipelineError("CONFLICT", "Narration text is empty.");
  if (text === scene.narrationText) return prisma.scene.findUniqueOrThrow({ where: { id: sceneId } });
  const updated = await prisma.scene.update({
    where: { id: sceneId },
    data: {
      narrationText: text,
      voiceAudioUrl: null,
      wordTimings: Prisma.DbNull,
      durationSeconds: estimateSpeechSeconds(text),
    },
  });
  await refreshAssetStatus(scene.projectId);
  return updated;
}

/** Voice one scene with edge-tts (optionally with new narration) and store the mp3. */
export async function regenerateSceneAudio(sceneId: string, options: { narrationText?: string } = {}) {
  const scene = await loadScene(sceneId);
  const { project } = scene;
  const text = options.narrationText?.trim() || scene.narrationText;
  const main = project.voice ?? project.channel.defaultVoice ?? DEFAULT_VOICE;
  // Two voices (optional per channel): lines the script gives to a second speaker use the second voice.
  const second = project.channel.multiVoice && project.channel.secondVoice?.trim() && readPlan(scene.plan).speaker === "second";
  const voice = voiceForLanguage(second ? project.channel.secondVoice!.trim() : main, project.channel.language);

  const speech = await synthesizeSpeech(text, { voice });
  const path = `projects/${project.id}/scenes/${scene.id}/voice-${shortHash(text, speech.voice)}.${speech.contentType === "audio/wav" ? "wav" : "mp3"}`;
  const voiceAudioUrl = await uploadObject(path, speech.audio, speech.contentType);

  const updated = await prisma.scene.update({
    where: { id: sceneId },
    data: {
      narrationText: text,
      voiceAudioUrl,
      wordTimings: asJson(speech.wordTimings),
      durationSeconds: speech.durationSeconds,
    },
  });
  await refreshAssetStatus(project.id);
  return updated;
}

// ─────────────────────────────────────────────────────────────
// Scene visuals
// ─────────────────────────────────────────────────────────────

export interface VisualRequest {
  source?: "POLLINATIONS" | "PEXELS" | "PINTEREST";
  /** New image prompt (Pollinations). Saved on the scene. */
  visualPrompt?: string;
  /** New stock search phrase (Pexels, Pinterest). Saved on the scene. */
  stockQuery?: string;
  /** Real video only (autopilot): no AI image and no stock photo, ever. */
  videoOnly?: boolean;
}

/** No video clip exists for the scene: the autopilot drops the topic for another one. */
export class NoVideoError extends PipelineError {
  constructor(message: string) {
    super("CONFLICT", message);
    this.name = "NoVideoError";
  }
}

/** Search phrases for a scene's stock video, most specific first. */
export function stockQueries(scene: { stockQuery: string | null; narrationText: string; visualPrompt: string | null }, topic: string, typed?: string): string[] {
  const words = (text: string, n: number) => text.replace(/[^\p{L}\p{N} ]+/gu, " ").split(/\s+/).filter(Boolean).slice(0, n).join(" ");
  const list = typed?.trim()
    ? [typed.trim()]
    : [scene.stockQuery?.trim(), words(scene.narrationText, 4), scene.visualPrompt ? words(scene.visualPrompt, 4) : "", words(topic, 3)];
  return [...new Set(list.filter((q): q is string => Boolean(q)))];
}

const IMAGE_EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Shown when anything but Google Flow tries to make a visual on a Flow-only channel. */
/** Body sections in a Flow-only Short (4 Flow clips with the hook and CTA). */
export const FLOW_ONLY_SECTIONS = 2;

export const FLOW_ONLY_VISUALS =
  "This channel is Google Flow only: every visual is a Google Flow clip, so AI images, stock, Pinterest and other video engines are turned off. Queue the scene with Google Flow instead.";

function defaultVisualSource(scene: Pick<Scene, "visualSource">): "POLLINATIONS" | "PEXELS" | "PINTEREST" {
  if (scene.visualSource === VisualSource.PEXELS || scene.visualSource === VisualSource.PINTEREST) return scene.visualSource;
  return VisualSource.POLLINATIONS;
}

/** Replace one scene's visual without touching any other scene. */
export async function regenerateSceneVisual(sceneId: string, request: VisualRequest = {}) {
  const scene = await loadScene(sceneId);
  const { project } = scene;
  if (project.channel.flowOnly) throw new PipelineError("CONFLICT", FLOW_ONLY_VISUALS);
  const canvas = canvasFor(project.format);
  const source = request.source ?? defaultVisualSource(scene);
  const query = request.stockQuery?.trim() || scene.stockQuery || scene.narrationText.split(/\s+/).slice(0, 4).join(" ");

  const pexels = async (): Promise<Prisma.SceneUpdateInput> => {
    const stock = await findStockVisual(query, {
      orientation: canvas.orientation,
      minDurationSeconds: scene.durationSeconds,
      excludeUrls: [scene.videoClipUrl, scene.imageUrl].filter((u): u is string => Boolean(u)),
    });
    if (!stock) throw new PipelineError("PROVIDER", `The stock library has no ${canvas.orientation} results for "${query}".`);
    return {
      stockQuery: query,
      visualSource: VisualSource.PEXELS,
      // Pexels assets are served from its CDN; clips are too large to copy through a serverless function.
      videoClipUrl: stock.kind === "video" ? stock.url : null,
      imageUrl: stock.kind === "video" ? stock.previewUrl : stock.url,
    };
  };

  const generateImage = async (): Promise<Prisma.SceneUpdateInput> => {
    const prompt = request.visualPrompt?.trim() || scene.visualPrompt?.trim();
    if (!prompt) throw new PipelineError("CONFLICT", "The scene has no visual prompt.");
    const style = project.channel.defaultVisualPrompt?.trim();
    const image = await generatePollinationsImage(style ? `${prompt}. Style: ${style}` : prompt, canvas);
    const ext = IMAGE_EXTENSIONS[image.contentType.split(";")[0]] ?? "jpg";
    const path = `projects/${project.id}/scenes/${scene.id}/visual-${shortHash(prompt, image.seed)}.${ext}`;
    return {
      visualPrompt: prompt,
      visualSource: VisualSource.POLLINATIONS,
      imageUrl: await uploadObject(path, image.bytes, image.contentType),
      videoClipUrl: null,
    };
  };

  // Automatic fills (no prompt typed by the operator) fall back to Pexels when Pollinations refuses
  // (402 payment required, 429, outages), so one provider can't stall autopilot.
  const pollinations = async (): Promise<Prisma.SceneUpdateInput> => {
    try {
      return await generateImage();
    } catch (error) {
      if (request.visualPrompt?.trim() || !(error instanceof PipelineError) || error.code !== "PROVIDER" || !stockConfigured()) throw error;
      try {
        return await pexels();
      } catch {
        throw error;
      }
    }
  };

  let data: Prisma.SceneUpdateInput;
  if (source === VisualSource.PINTEREST) {
    // Pinterest is scraped by a worker outside Vercel (cloud/pinterest/), so this only queues the
    // search. Pinterest scenes are video-only: no placeholder image, and a still the scene had is
    // dropped, so the scene (and its render) waits for the worker's video.
    if (!request.stockQuery?.trim() && scene.aiClipEngine === "PINTEREST" && scene.aiClipStatus === AiClipStatus.FAILED) {
      // Automatic fills don't re-run a search that already failed; the operator edits the query instead.
      throw new PipelineError("PROVIDER", `Pinterest found no video for "${query}": ${scene.aiClipError ?? "unknown error"}. Try another search phrase.`);
    }
    data = {
      ...(scene.videoClipUrl ? {} : { imageUrl: null }),
      stockQuery: query,
      aiClipEngine: "PINTEREST",
      aiClipStatus: AiClipStatus.QUEUED,
      aiClipPrompt: query.slice(0, 120),
      aiClipError: null,
      aiClipRequestId: null,
      aiClipUpdatedAt: new Date(),
    };
  } else if (request.videoOnly) {
    // Real video only: a library clip or a generated clip, never a picture.
    const filled = await fillRealVideo(scene, request);
    if (!filled) return prisma.scene.findUniqueOrThrow({ where: { id: sceneId } });
    data = filled;
  } else if (source === VisualSource.PEXELS) {
    data = await pexels();
  } else {
    data = await pollinations();
  }

  const updated = await prisma.scene.update({ where: { id: sceneId }, data });
  await refreshAssetStatus(project.id);
  return updated;
}

type LoadedScene = Awaited<ReturnType<typeof loadScene>>;

/** Ask Google Flow for the scene's clip when a Flow worker is there and the daily limit allows it. */
async function canGenerate(projectId: string): Promise<boolean> {
  if (optionalEnvFlag("GENERATED_CLIPS") === false) return false;
  const status = await flowWorkerStatus().catch(() => null);
  if (!status?.ready) return false;
  return aiClipAllowed(projectId);
}

function optionalEnvFlag(name: string): boolean | null {
  const v = process.env[name]?.trim().toLowerCase();
  return v ? v !== "off" && v !== "false" : null;
}

function clipData(clip: StockClip, query: string, scene: LoadedScene): Prisma.SceneUpdateInput {
  return {
    stockQuery: query,
    visualSource: VisualSource.PEXELS,
    videoClipUrl: clip.url,
    imageUrl: clip.previewUrl,
    clipKey: clip.key,
    clipCredit: clip.credit,
    clipHasAudio: clip.hasAudio ?? null,
    clipStartSeconds: clip.startSeconds ?? null,
    // A new clip needs its own sound check.
    sfxUrl: null,
    sfxLabel: null,
    sfxCredit: null,
    plan: asJson(mergePlan(scene.plan, { soundChecked: false })),
    // A generated clip that never came is withdrawn, so no credits go to it later.
    ...(scene.aiClipEngine === "FLOW" ? { aiClipStatus: null, aiClipError: null, aiClipUpdatedAt: new Date() } : {}),
  };
}

function generateData(scene: LoadedScene, plan: ReturnType<typeof readPlan>): Prisma.SceneUpdateInput {
  const style = scene.project.channel.defaultVisualPrompt?.trim();
  const prompt = (scene.visualPrompt?.trim() || scene.narrationText).slice(0, 400);
  return {
    aiClipEngine: "FLOW",
    aiClipStatus: AiClipStatus.QUEUED,
    aiClipPrompt: (style ? `${prompt}. Style: ${style}` : prompt).slice(0, 450),
    aiClipError: null,
    aiClipRequestId: null,
    aiClipUpdatedAt: new Date(),
    imageUrl: null,
    plan: asJson({ ...plan, generated: true }),
  };
}

/**
 * Fill a scene with real video. In order:
 *   1. the script planned a generated shot → Google Flow (when a worker and the daily limit allow),
 *   2. library clips for the plan's searches (not used in this video, not used in the last 7 days),
 *   3. Gemini's new searches,
 *   4. a generated clip after all,
 *   5. the narration reworded around something filmable, and its searches,
 *   6. give up (NoVideoError): the autopilot then moves the slot to a new topic.
 * Returns null when nothing changed yet (the scene waits for its generated clip).
 */
/** The footage planner found no gameplay for this scene (not a download that failed or ran late). */
export function gameplayMissing(scene: { aiClipEngine?: string | null; aiClipStatus?: string | null; aiClipError?: string | null }): boolean {
  return scene.aiClipEngine === "FOOTAGE" && scene.aiClipStatus === AiClipStatus.FAILED && /fit this scene|No footage we may use/.test(scene.aiClipError ?? "");
}

async function fillRealVideo(scene: LoadedScene, request: VisualRequest): Promise<Prisma.SceneUpdateInput | null> {
  const { project } = scene;
  // Game channels: a real-world stock clip or an AI clip under a game topic makes viewers swipe
  // away, so a scene with no gameplay sends the video to a new topic instead (the operator's own
  // search phrase still goes to the libraries).
  const game = (await channelWorld({ id: project.channelId, niche: project.channel.niche ?? null })) === "game";
  if (game && gameplayMissing(scene) && !request.stockQuery?.trim()) {
    throw new NoVideoError(`No gameplay fits scene ${scene.sceneIndex + 1}, and a real-world clip would not match a game video.`);
  }
  const canvas = canvasFor(project.format);
  const topic = project.title?.trim() || project.topic;
  let plan = readPlan(scene.plan);
  if (generatingClip(scene)) return null;
  const flowGaveUp = scene.aiClipEngine === "FLOW" && !scene.videoClipUrl;

  if (!game && plan.visualMode === "generate" && !plan.generated && !request.stockQuery?.trim() && (await canGenerate(project.id))) {
    return generateData(scene, plan);
  }

  const banned = await bannedClips({ projectId: project.id, sceneId: scene.id, plan: scene.plan });
  const search = (queries: string[]) => findSceneClip(queries, { orientation: canvas.orientation, minDurationSeconds: scene.durationSeconds, banned });
  const done = async (clip: StockClip, query: string) => {
    await recordClipUse({ projectId: project.id, sceneId: scene.id, clipKey: clip.key });
    return clipData(clip, query, scene);
  };

  const queries = sceneQueries(scene, topic, request.stockQuery);
  const first = await search(queries);
  if (first.clip) return done(first.clip, first.query!);
  // Every library failed (outage, quota): try again later rather than rewriting the scene.
  if (first.calls > 0 && first.errors.length >= first.calls) {
    throw new PipelineError("PROVIDER", `The video libraries didn't answer: ${first.errors.slice(0, 3).join("; ")}`);
  }
  const tried = [...queries];
  const rewrites = plan.rewrites ?? 0;

  if (rewrites < 1) {
    const fresh = await rewriteSearchQueries({ topic, narration: scene.narrationText, language: project.channel.language, tried });
    plan = { ...plan, rewrites: 1, searchQueries: fresh.slice(0, 3) };
    await prisma.scene.update({ where: { id: scene.id }, data: { plan: asJson(plan) } });
    const second = await search(fresh);
    if (second.clip) return { ...(await done(second.clip, second.query!)), plan: asJson({ ...plan, soundChecked: false }) };
    tried.push(...fresh);
  }

  if (!game && !plan.generated && !flowGaveUp && (await canGenerate(project.id))) return generateData(scene, plan);

  if ((plan.rewrites ?? 0) < 2) {
    const rewritten = await rewriteNarration({ topic, narration: scene.narrationText, language: project.channel.language, tried });
    plan = { ...plan, rewrites: 2, searchQueries: rewritten.searchQueries.slice(0, 3) };
    // New words need a new voiceover; the fill makes it on its next pass.
    const narration: Prisma.SceneUpdateInput = {
      narrationText: rewritten.narration,
      voiceAudioUrl: null,
      wordTimings: Prisma.DbNull,
      durationSeconds: estimateSpeechSeconds(rewritten.narration),
    };
    const third = await search(rewritten.searchQueries);
    if (third.clip) return { ...(await done(third.clip, third.query!)), ...narration, plan: asJson({ ...plan, soundChecked: false }) };
    await prisma.scene.update({ where: { id: scene.id }, data: { ...narration, plan: asJson(plan) } });
    tried.push(...rewritten.searchQueries);
  }
  throw new NoVideoError(`No video clip found for scene ${scene.sceneIndex + 1} (searched: ${tried.join("; ")}).`);
}

// ─────────────────────────────────────────────────────────────
// Bulk assets
// ─────────────────────────────────────────────────────────────

export interface SceneFillResult {
  sceneIndex: number;
  skipped: "locked" | null;
  generated: Array<"audio" | "visual">;
  errors: string[];
  /** Every error came from an outside service (outage, quota, payment wall), so retrying later may work. */
  providerOnly?: boolean;
  /** No video clip exists for this scene (video-only fills). */
  noVideo?: boolean;
}

/**
 * Fill whatever one scene is missing (voice, then visual). The studio calls this scene by scene
 * so each request stays well inside a serverless time limit and the operator sees progress.
 */
export async function fillSceneAssets(
  sceneId: string,
  options: { visualSource?: VisualRequest["source"]; voiceOnly?: boolean; videoOnly?: boolean } = {},
): Promise<SceneFillResult> {
  const scene = await prisma.scene.findUnique({ where: { id: sceneId }, include: { project: { select: { channel: { select: { flowOnly: true } } } } } });
  if (!scene) throw new PipelineError("NOT_FOUND", `Scene ${sceneId} not found.`);
  const voiceOnly = options.voiceOnly || scene.project.channel.flowOnly;
  const result: SceneFillResult = { sceneIndex: scene.sceneIndex, skipped: null, generated: [], errors: [] };
  if (scene.locked) return { ...result, skipped: "locked" };
  let providerOnly = true;
  const fail = (what: string, error: unknown) => {
    result.errors.push(`${what}: ${errorMessage(error)}`);
    if (!(error instanceof PipelineError && error.code === "PROVIDER")) providerOnly = false;
  };

  if (!scene.voiceAudioUrl) {
    try {
      await regenerateSceneAudio(sceneId);
      result.generated.push("audio");
    } catch (error) {
      fail("Voice", error);
    }
  }
  // Flow-only channels: Google Flow makes every visual, so only the voice is generated here.
  if (!voiceOnly && !scene.imageUrl && !scene.videoClipUrl && !pinterestPending(scene) && !footagePending(scene) && !generatingClip(scene)) {
    try {
      await regenerateSceneVisual(sceneId, { source: options.visualSource, videoOnly: options.videoOnly });
      result.generated.push("visual");
    } catch (error) {
      if (error instanceof NoVideoError) result.noVideo = true;
      fail("Visual", error);
    }
  }
  if (result.errors.length) result.providerOnly = providerOnly;
  return result;
}

export interface AssetRunSummary {
  generated: number;
  skippedLocked: number[];
  failed: Array<{ sceneIndex: number; step: "audio" | "visual"; error: string }>;
  status: ProjectStatus;
}

/**
 * Fill in missing voiceovers and visuals, one scene at a time (the free providers throttle
 * parallel requests). Locked scenes are skipped. One failure doesn't stop the run.
 */
export async function generateProjectAssets(projectId: string): Promise<AssetRunSummary> {
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    include: { scenes: { orderBy: { sceneIndex: "asc" } } },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${projectId} not found.`);
  assertEditable(project.status);
  if (project.scenes.length === 0) throw new PipelineError("CONFLICT", "Generate the script before its assets.");

  const summary: AssetRunSummary = { generated: 0, skippedLocked: [], failed: [], status: project.status };
  for (const scene of project.scenes) {
    if (scene.locked) {
      if (!sceneHasAssets(scene)) summary.skippedLocked.push(scene.sceneIndex);
      continue;
    }
    if (!scene.voiceAudioUrl) {
      try {
        await regenerateSceneAudio(scene.id);
        summary.generated++;
      } catch (error) {
        summary.failed.push({ sceneIndex: scene.sceneIndex, step: "audio", error: errorMessage(error) });
      }
    }
    if (!scene.imageUrl && !scene.videoClipUrl && !pinterestPending(scene)) {
      try {
        await regenerateSceneVisual(scene.id);
        summary.generated++;
      } catch (error) {
        summary.failed.push({ sceneIndex: scene.sceneIndex, step: "visual", error: errorMessage(error) });
      }
    }
  }

  // A no-op run leaves status and lastError alone, so it can't demote a RENDERED project
  // or wipe the message explaining why a render FAILED.
  if (summary.generated === 0 && summary.failed.length === 0) return summary;

  if (summary.generated > 0) await refreshAssetStatus(projectId);
  const lastError = summary.failed.length
    ? summary.failed.map((f) => `Scene ${f.sceneIndex + 1} ${f.step}: ${f.error}`).join("\n")
    : null;
  const after = await prisma.videoProject.update({ where: { id: projectId }, data: { lastError } });
  summary.status = after.status;
  return summary;
}

// ─────────────────────────────────────────────────────────────
// Cloud render
// ─────────────────────────────────────────────────────────────

/** Claim the project for rendering, then fire the GitHub Actions workflow. */
export async function dispatchCloudRender(projectId: string) {
  const project = await prisma.videoProject.findUnique({
    where: { id: projectId },
    include: {
      scenes: { select: { sceneIndex: true, voiceAudioUrl: true, imageUrl: true, videoClipUrl: true, durationSeconds: true } },
    },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${projectId} not found.`);
  if (!RENDERABLE.includes(project.status)) {
    throw new PipelineError("CONFLICT", `A ${project.status} project can't be sent to the renderer.`);
  }
  const incomplete = project.scenes.filter((s) => !sceneHasAssets(s)).map((s) => s.sceneIndex + 1);
  if (project.scenes.length === 0 || incomplete.length > 0) {
    throw new PipelineError("CONFLICT", `Scenes ${incomplete.join(", ") || "(none)"} still need audio or a visual.`);
  }

  // Atomic claim: two clicks on "Dispatch Cloud Render" can't start two runners.
  const claimed = await prisma.videoProject.updateMany({
    where: { id: projectId, status: { in: RENDERABLE } },
    data: {
      status: ProjectStatus.QUEUED_FOR_RENDER,
      lastError: null,
      renderRunId: null,
      renderStartedAt: null,
      renderFinishedAt: null,
    },
  });
  if (claimed.count === 0) throw new PipelineError("CONFLICT", "This project is already queued for rendering.");

  try {
    return await dispatchRenderWorkflow(projectId);
  } catch (error) {
    await prisma.videoProject.update({
      where: { id: projectId },
      data: { status: project.status, lastError: `Render dispatch failed: ${errorMessage(error)}` },
    });
    throw error;
  }
}
