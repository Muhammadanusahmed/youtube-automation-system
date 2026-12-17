import { z } from "zod";
import { isFlowClip } from "./flowPlan";
import { ProjectStatus } from "@/generated/prisma/enums";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { createSignedUpload, maxObjectBytes, publicObjectUrl } from "@/lib/storage";
import { sceneHasAssets } from "./pipeline";
import { qualityGateApplies } from "./qualityGate";
import { readPlan } from "./scenePlan";
import type { AckResponse, RenderEvent, RenderJob, RenderedResponse, StartedResponse } from "./renderContract";
import { buildYouTubeMetadata, getChannelAccessToken, wantedVisibility } from "./youtube";
import { isLockedPrivate } from "./youtubeVisibility";

/**
 * Server side of the render webhook. Every transition is a guarded `updateMany` so a stale or
 * duplicate event from one runner can never overwrite the state another runner owns.
 */

/** Statuses a runner may claim. Direct `workflow_dispatch` runs start from the finished states. */
const STARTABLE: ProjectStatus[] = [
  ProjectStatus.QUEUED_FOR_RENDER,
  ProjectStatus.ASSETS_READY,
  ProjectStatus.RENDERED,
  ProjectStatus.FAILED,
];

export function renderObjectPath(projectId: string, runId: string): string {
  return `projects/${projectId}/renders/run-${runId}.mp4`;
}

export function thumbnailObjectPath(projectId: string, runId: string): string {
  return `projects/${projectId}/renders/run-${runId}-thumbnail.jpg`;
}

const ThumbSchema = z.object({ thumbnailText: z.string().optional(), thumbnailScene: z.number().int().optional() });

/** The script's thumbnail pick (scene and words), else the hook and the title's first words. */
export function thumbnailPlan(script: unknown, title: string | null, sceneCount: number): { sceneIndex: number; text: string } {
  const parsed = ThumbSchema.safeParse(script ?? {});
  const pick = parsed.success ? parsed.data : {};
  const sceneIndex = pick.thumbnailScene !== undefined && pick.thumbnailScene < sceneCount ? pick.thumbnailScene : 0;
  const text = pick.thumbnailText?.trim() || (title ?? "").split(/\s+/).slice(0, 4).join(" ");
  return { sceneIndex, text: text.slice(0, 40) };
}

const WordsSchema = z.array(z.object({ word: z.string(), startMs: z.number(), endMs: z.number() }));

function clip(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function onStarted(e: Extract<RenderEvent, { event: "started" }>): Promise<StartedResponse> {
  const project = await prisma.videoProject.findUnique({
    where: { id: e.projectId },
    include: {
      scenes: { orderBy: { sceneIndex: "asc" } },
      channel: { select: { name: true, brandFrame: true, brandAssets: { where: { kind: "avatar" }, orderBy: { createdAt: "desc" }, take: 1, select: { imageUrl: true } } } },
    },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${e.projectId} not found.`);

  const rerunOfSameJob = project.status === ProjectStatus.RENDERING && project.renderRunId === e.runId;
  if (!rerunOfSameJob && !STARTABLE.includes(project.status)) {
    throw new PipelineError("CONFLICT", `Project is ${project.status}; this run can't render it.`);
  }

  const incomplete = project.scenes.filter((s) => !sceneHasAssets(s)).map((s) => s.sceneIndex + 1);
  if (project.scenes.length === 0 || incomplete.length > 0) {
    const message = `Render refused: scenes ${incomplete.join(", ") || "(none)"} are missing audio or visuals.`;
    await prisma.videoProject.updateMany({
      where: { id: e.projectId, status: ProjectStatus.QUEUED_FOR_RENDER },
      data: { status: ProjectStatus.FAILED, lastError: message },
    });
    throw new PipelineError("CONFLICT", message);
  }

  const claimed = await prisma.videoProject.updateMany({
    where: {
      id: e.projectId,
      OR: [{ status: { in: STARTABLE } }, { status: ProjectStatus.RENDERING, renderRunId: e.runId }],
    },
    data: {
      status: ProjectStatus.RENDERING,
      renderRunId: e.runId,
      renderStartedAt: new Date(),
      renderFinishedAt: null,
      lastError: null,
    },
  });
  if (claimed.count === 0) throw new PipelineError("CONFLICT", "Another run claimed this project first.");

  const upload = await createSignedUpload(renderObjectPath(e.projectId, e.runId), "video/mp4");
  const thumb = thumbnailPlan(project.script, project.title, project.scenes.length);
  const thumbUpload = thumb.text ? await createSignedUpload(thumbnailObjectPath(e.projectId, e.runId), "image/jpeg").catch(() => null) : null;
  const job: RenderJob = {
    projectId: project.id,
    format: project.format,
    captions: true,
    scenes: project.scenes.map((s) => {
      const words = WordsSchema.safeParse(s.wordTimings);
      return {
        sceneIndex: s.sceneIndex,
        audioUrl: s.voiceAudioUrl!,
        imageUrl: s.imageUrl,
        videoClipUrl: s.videoClipUrl,
        durationSeconds: s.durationSeconds,
        words: words.success ? words.data : [],
        ...renderExtras(s),
      };
    }),
    brand: project.channel.brandFrame
      ? { name: project.channel.name, color: "#FFB703", avatarUrl: project.channel.brandAssets[0]?.imageUrl ?? null, cta: "Subscribe for a new story every day!" }
      : null,
    upload: { url: upload.url, method: upload.method, headers: upload.headers },
    musicUrl: project.musicUrl || null,
    thumbnail: thumbUpload ? { ...thumb, upload: { url: thumbUpload.url, method: thumbUpload.method, headers: thumbUpload.headers } } : null,
    maxBytes: maxObjectBytes(),
  };
  return { job };
}

/** What the editor needs from a scene besides its voice and picture. */
export function renderExtras(s: { plan?: unknown; clipHasAudio?: boolean | null; clipStartSeconds?: number | null; sfxUrl?: string | null; videoClipUrl: string | null }) {
  const plan = readPlan(s.plan);
  return {
    clipAudio: Boolean(s.videoClipUrl && s.clipHasAudio),
    clipStartSeconds: s.clipStartSeconds ?? null,
    sfxUrl: s.clipHasAudio ? null : (s.sfxUrl ?? null),
    edit: plan.edit ?? null,
    onScreenText: plan.onScreenText ?? null,
    emphasis: plan.emphasis ?? [],
  };
}

async function onRendered(e: Extract<RenderEvent, { event: "rendered" }>): Promise<RenderedResponse> {
  const project = await prisma.videoProject.findUnique({
    where: { id: e.projectId },
    include: { channel: true, scenes: { select: { sceneIndex: true, durationSeconds: true, videoClipUrl: true, aiClipEngine: true, aiClipStatus: true, aiClipPrompt: true, locked: true, clipCredit: true, sfxCredit: true, clipHasAudio: true } } },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${e.projectId} not found.`);

  const videoUrl = publicObjectUrl(renderObjectPath(e.projectId, e.runId));
  const done = await prisma.videoProject.updateMany({
    where: { id: e.projectId, status: ProjectStatus.RENDERING, renderRunId: e.runId },
    data: {
      status: ProjectStatus.RENDERED,
      renderedVideoUrl: videoUrl,
      renderFinishedAt: new Date(),
      lastError: null,
      // A new render is reviewed again before it may be published.
      qualityScore: null,
      ...(e.thumbnail ? { thumbnailUrl: publicObjectUrl(thumbnailObjectPath(e.projectId, e.runId)) } : {}),
    },
  });
  // Idempotent for the same run: a retry after a lost response must still get publish instructions.
  const alreadyRecorded = project.status === ProjectStatus.RENDERED && project.renderRunId === e.runId;
  if (done.count === 0 && !alreadyRecorded) throw new PipelineError("CONFLICT", "This run no longer owns the project's render.");

  if (!project.channel.autoPublish || project.youtubeVideoId) return { videoUrl, publish: null };
  // Autopilot videos are watched by Gemini first; the autopilot publishes them once they pass.
  if (qualityGateApplies(project)) return { videoUrl, publish: null };
  // A Flow-only channel never uploads a render with a scene that isn't a finished Google Flow clip.
  if (project.channel.flowOnly && !project.scenes.every((s) => s.locked || isFlowClip(s))) return { videoUrl, publish: null };
  try {
    const accessToken = await getChannelAccessToken(project.channel);
    return { videoUrl, publish: { accessToken, metadata: buildYouTubeMetadata(project, project.scenes, project.channel) } };
  } catch (error) {
    // The render itself succeeded; keep it and explain why publishing didn't happen.
    await prisma.videoProject.update({
      where: { id: e.projectId },
      data: { lastError: clip(`Auto-publish skipped: ${errorMessage(error)}`) },
    });
    return { videoUrl, publish: null };
  }
}

async function onPublished(e: Extract<RenderEvent, { event: "published" }>): Promise<AckResponse> {
  const project = await prisma.videoProject.findUnique({
    where: { id: e.projectId },
    select: { status: true, youtubeVideoId: true, privacy: true },
  });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${e.projectId} not found.`);

  const now = new Date();
  const done = await prisma.videoProject.updateMany({
    where: { id: e.projectId, status: ProjectStatus.RENDERED, renderRunId: e.runId },
    data: {
      status: ProjectStatus.PUBLISHED,
      youtubeVideoId: e.youtubeVideoId,
      publishedAt: now,
      lastError: null,
      // Uploads from an unaudited Google Cloud project come back private whatever was asked for.
      youtubeLocked: e.visibility ? isLockedPrivate(wantedVisibility(project.privacy), e.visibility, now) : false,
      youtubeCheckedAt: e.visibility ? now : null,
    },
  });
  if (done.count > 0) return { ok: true };
  if (project.status === ProjectStatus.PUBLISHED && project.youtubeVideoId === e.youtubeVideoId) {
    return { ok: true, ignored: true }; // duplicate delivery
  }
  throw new PipelineError("CONFLICT", "Project is not awaiting publication from this run.");
}

async function onFailed(e: Extract<RenderEvent, { event: "failed" }>): Promise<AckResponse> {
  const done =
    e.stage === "render"
      ? await prisma.videoProject.updateMany({
          // QUEUED covers runs that died before claiming (bad secret, install failure...).
          where: {
            id: e.projectId,
            OR: [{ status: ProjectStatus.QUEUED_FOR_RENDER }, { status: ProjectStatus.RENDERING, renderRunId: e.runId }],
          },
          data: { status: ProjectStatus.FAILED, lastError: clip(e.error), renderFinishedAt: new Date() },
        })
      : await prisma.videoProject.updateMany({
          // Publishing failed after a good render: keep RENDERED so the video isn't lost.
          where: { id: e.projectId, status: ProjectStatus.RENDERED, renderRunId: e.runId },
          data: { lastError: clip(`Auto-publish failed: ${e.error}`) },
        });
  // A second report of the same failure (worker + workflow fallback) is expected and harmless.
  return done.count === 0 ? { ok: true, ignored: true } : { ok: true };
}

export async function handleRenderEvent(event: RenderEvent): Promise<StartedResponse | RenderedResponse | AckResponse> {
  switch (event.event) {
    case "started":
      return onStarted(event);
    case "rendered":
      return onRendered(event);
    case "published":
      return onPublished(event);
    case "failed":
      return onFailed(event);
  }
}
