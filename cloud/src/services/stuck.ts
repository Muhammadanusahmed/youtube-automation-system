import { ProjectStatus } from "@/generated/prisma/enums";
import { PipelineError } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { rescheduleProject } from "./overdue";
import { sceneHasAssets } from "./pipeline";
import { deleteProject } from "./projects";

/**
 * Half-finished videos: everything that isn't on YouTube and has stopped moving. The studio's
 * Stuck page lists them with the reason, and the operator retries (fresh attempts, next free
 * slot, files kept) or trashes each one. The autopilot trashes its own videos that hit errors and
 * still haven't rendered AUTO_TRASH_AFTER_MS after they were planned; rendered videos and operator-made videos are
 * never trashed automatically.
 */

/** A video that hasn't changed for this long, and isn't done, counts as stuck. */
export const STUCK_AFTER_MS = 12 * 60 * 60 * 1000;
/** Autopilot videos that never rendered are trashed after being stuck this long. */
export const AUTO_TRASH_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** Renders are only stuck once housekeeping would call them stale. */
const RENDER_STUCK_MS = 3 * 60 * 60 * 1000;
const AUTO_TRASH_BATCH = 10;

export type StuckStage = "topic" | "script" | "voice" | "visual" | "render" | "publish" | "failed";

export interface StuckSceneInfo {
  voiceAudioUrl: string | null;
  imageUrl: string | null;
  videoClipUrl: string | null;
  durationSeconds: number;
  locked?: boolean;
}

export interface StuckProjectInfo {
  status: ProjectStatus;
  renderedVideoUrl: string | null;
  lastError: string | null;
  autopilotFailures: number;
  autopilotRetryAt: Date | null;
  scenes: StuckSceneInfo[];
}

export interface Diagnosis {
  stage: StuckStage;
  /** One line for the studio: what is missing and why it stopped. */
  reason: string;
}

/** Where a video stopped, and the best explanation the database has for it. */
export function diagnoseStuck(project: StuckProjectInfo, now: Date = new Date()): Diagnosis {
  const error = project.lastError?.trim().split("\n")[0]?.slice(0, 240) ?? null;
  const why = (text: string) => (error ? `${text}: ${error}` : text);
  const paused = project.autopilotRetryAt && project.autopilotRetryAt.getTime() > now.getTime() ? " (autopilot retries later)" : "";
  const gaveUp = project.autopilotFailures >= 3 ? ` after ${project.autopilotFailures} attempts` : "";

  if (project.renderedVideoUrl || project.status === ProjectStatus.RENDERED) {
    return { stage: "publish", reason: why(`Rendered but not on YouTube${gaveUp}`) + paused };
  }
  if (project.status === ProjectStatus.QUEUED_FOR_RENDER || project.status === ProjectStatus.RENDERING) {
    return { stage: "render", reason: why("Render stopped reporting") };
  }
  if (project.scenes.length === 0) {
    return project.status === ProjectStatus.FAILED
      ? { stage: "failed", reason: why(`Script failed${gaveUp}`) + paused }
      : { stage: project.status === ProjectStatus.DRAFT ? "topic" : "script", reason: why("No script yet") + paused };
  }
  const total = project.scenes.length;
  const noVoice = project.scenes.filter((s) => !s.locked && !s.voiceAudioUrl).length;
  const noVisual = project.scenes.filter((s) => !s.locked && !s.imageUrl && !s.videoClipUrl).length;
  if (noVoice) return { stage: "voice", reason: why(`Voice missing on ${noVoice} of ${total} scenes${gaveUp}`) + paused };
  if (noVisual) return { stage: "visual", reason: why(`Visual missing on ${noVisual} of ${total} scenes${gaveUp}`) + paused };
  if (project.scenes.every((s) => s.locked || sceneHasAssets(s))) return { stage: "render", reason: why(`Ready, waiting for a render${gaveUp}`) + paused };
  return { stage: "failed", reason: why(`Stopped${gaveUp}`) + paused };
}

const stuckSelect = {
  id: true,
  title: true,
  topic: true,
  status: true,
  autopilot: true,
  scheduledFor: true,
  renderedVideoUrl: true,
  lastError: true,
  autopilotFailures: true,
  autopilotRetryAt: true,
  createdAt: true,
  updatedAt: true,
  channel: { select: { id: true, name: true } },
  scenes: { select: { voiceAudioUrl: true, imageUrl: true, videoClipUrl: true, durationSeconds: true, locked: true } },
} as const;

/** Not on YouTube and either failed, given up, paused by a refusing service, or idle for STUCK_AFTER_MS. */
function stuckWhere(now: Date) {
  const idleSince = new Date(now.getTime() - STUCK_AFTER_MS);
  return {
    youtubeVideoId: null,
    status: { not: ProjectStatus.PUBLISHED },
    OR: [
      { status: ProjectStatus.FAILED },
      { autopilotFailures: { gt: 0 } },
      { autopilotRetryAt: { gt: now } },
      { status: { in: [ProjectStatus.QUEUED_FOR_RENDER, ProjectStatus.RENDERING] }, updatedAt: { lt: new Date(now.getTime() - RENDER_STUCK_MS) } },
      { status: { notIn: [ProjectStatus.QUEUED_FOR_RENDER, ProjectStatus.RENDERING] }, updatedAt: { lt: idleSince } },
    ],
  };
}

export interface StuckVideo {
  id: string;
  title: string;
  channel: { id: string; name: string };
  status: ProjectStatus;
  autopilot: boolean;
  stage: StuckStage;
  reason: string;
  scheduledFor: Date | null;
  stuckSince: Date;
  /** When the autopilot will trash it, or null if it never will. */
  autoTrashAt: Date | null;
}

export function willAutoTrash(project: {
  autopilot: boolean;
  renderedVideoUrl: string | null;
  status: ProjectStatus;
  lastError: string | null;
  autopilotFailures: number;
  autopilotRetryAt: Date | null;
}): boolean {
  const hitError = project.status === ProjectStatus.FAILED || project.autopilotFailures > 0 || !!project.autopilotRetryAt || !!project.lastError;
  return (
    project.autopilot &&
    hitError &&
    !project.renderedVideoUrl &&
    project.status !== ProjectStatus.RENDERED &&
    project.status !== ProjectStatus.QUEUED_FOR_RENDER &&
    project.status !== ProjectStatus.RENDERING
  );
}

export async function listStuckVideos(now: Date = new Date()): Promise<StuckVideo[]> {
  const rows = await prisma.videoProject.findMany({ where: stuckWhere(now), orderBy: { updatedAt: "asc" }, take: 200, select: stuckSelect });
  return rows.map((p) => {
    const { stage, reason } = diagnoseStuck(p, now);
    return {
      id: p.id,
      title: p.title ?? p.topic,
      channel: p.channel,
      status: p.status,
      autopilot: p.autopilot,
      stage,
      reason,
      scheduledFor: p.scheduledFor,
      stuckSince: p.updatedAt,
      autoTrashAt: willAutoTrash(p) ? new Date(Math.max(p.createdAt.getTime() + AUTO_TRASH_AFTER_MS, now.getTime())) : null,
    };
  });
}

export async function countStuckVideos(now: Date = new Date()): Promise<number> {
  return prisma.videoProject.count({ where: stuckWhere(now) });
}

/** "Retry": a fresh set of autopilot attempts from the furthest stage its files support, in the next free slot. */
export async function retryStuckVideo(projectId: string, now: Date = new Date()) {
  await rescheduleProject(projectId, now);
  const project = await prisma.videoProject.findUnique({ where: { id: projectId }, select: { title: true, topic: true, channelId: true } });
  if (!project) throw new PipelineError("NOT_FOUND", "Video not found.");
  const message = `"${project.title ?? project.topic}" will be retried from where it stopped.`;
  await prisma.autopilotEvent.create({ data: { level: "info", action: "retried", message, channelId: project.channelId, projectId } });
  return { message };
}

/** "Trash": delete the video and its scenes. Its slot frees up for the next planned video. */
export async function trashStuckVideo(projectId: string) {
  const project = await prisma.videoProject.findUnique({ where: { id: projectId }, select: { title: true, topic: true, channelId: true } });
  if (!project) throw new PipelineError("NOT_FOUND", "Video not found.");
  await deleteProject(projectId);
  const message = `"${project.title ?? project.topic}" moved to trash.`;
  await prisma.autopilotEvent.create({ data: { level: "info", action: "trashed", message, channelId: project.channelId } });
  return { message };
}

/**
 * Autopilot housekeeping: delete the autopilot's own videos that never rendered and haven't moved
 * for AUTO_TRASH_AFTER_MS. They hold no finished work, and the autopilot plans a fresh video
 * for the freed slot. Returns the titles trashed.
 */
export async function autoTrashStale(now: Date = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - AUTO_TRASH_AFTER_MS);
  const stale = await prisma.videoProject.findMany({
    where: autoTrashWhere(cutoff),
    orderBy: { createdAt: "asc" },
    take: AUTO_TRASH_BATCH,
    select: { id: true, title: true, topic: true, channelId: true },
  });
  const trashed: string[] = [];
  for (const p of stale) {
    // Re-checked in the delete itself, so a video that rendered meanwhile is never lost.
    const { count } = await prisma.videoProject.deleteMany({ where: { id: p.id, ...autoTrashWhere(cutoff) } });
    if (!count) continue;
    const title = p.title ?? p.topic;
    trashed.push(title);
    await prisma.autopilotEvent.create({
      data: { level: "info", action: "trashed", message: `"${title}" kept failing for 3 days without a render, so the autopilot trashed it.`, channelId: p.channelId },
    });
  }
  return trashed;
}

/**
 * The autopilot's own videos, made over AUTO_TRASH_AFTER_MS ago, never rendered, that have hit an
 * error. Videos planned ahead that are simply waiting their turn carry no error and are kept.
 */
function autoTrashWhere(cutoff: Date) {
  return {
    autopilot: true,
    youtubeVideoId: null,
    renderedVideoUrl: null,
    status: { in: [ProjectStatus.DRAFT, ProjectStatus.SCRIPTED, ProjectStatus.ASSETS_READY, ProjectStatus.FAILED] },
    createdAt: { lt: cutoff },
    OR: [{ status: ProjectStatus.FAILED }, { autopilotFailures: { gt: 0 } }, { autopilotRetryAt: { not: null } }, { lastError: { not: null } }],
  };
}
