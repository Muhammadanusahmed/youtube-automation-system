import { Prisma, type Channel, type Scene, type VideoProject } from "@/generated/prisma/client";
import { ProjectStatus, VisualSource } from "@/generated/prisma/enums";
import { optionalEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { analyzeChannel, findChannelToAnalyze } from "./analytics";
import { findChannelForGrowthReview, packageProject, runGrowthReview } from "./labsAutomation";
import { dispatchCloudRender, fillSceneAssets, generateProjectScript, sceneHasAssets, sceneNeedsFill } from "./pipeline";
import { fallbackFlowShot, isFlowClip, needsFlowPlan, needsFlowShot, planFlowHook, planFlowScenes } from "./flowPlan";
import { dropQueuedFlowClips, flowWorkerStatus } from "./flowWorker";
import { growthBrief } from "./growthGoal";
import { findChannelForMastermind, runMastermind } from "./mastermind";
import { pollMuapiClips } from "./muapi";
import { runOfficer } from "./officer";
import { rescheduleOverdue } from "./overdue";
import { autoTrashStale } from "./stuck";
import { recordAutopilotHeartbeat, runHealthCheck } from "./healthAlerts";
import { autoClipStep } from "./clipAutopilot";
import { remindCampaignSubmit, runCampaignScout } from "./campaignScout";
import { latestTrendBrief, runTrendRadar } from "./trendRadar";
import { topicGuard } from "./topicGuard";
import { findGameplayLibrary, footageMenu, isGameWorld, rememberFootage } from "./gameFootage";
import { markRequestPlanned, nextViewerRequest, releaseRequests, runViewerRequests, type ViewerRequest } from "./viewerRequests";
import type { FootageSource } from "./footage";
import { footageEnabled, needsFootagePlan, nudgeFootageWorker, planFootage } from "./footage";
import { footagePending } from "./footageContract";
import { findVideoToAutoPublish, publishRenderedProject } from "./publish";
import { firstFreeSlotPerDay, formatSlot, isValidCron } from "./schedule";
import { findVideoToReview, precheckProject, qualityGateEnabled, reviewRenderedProject, scenesToPrecheck } from "./qualityGate";
import { musicForProject, soundForScene } from "./sound";
import { readPlan } from "./scenePlan";
import { proposeTopic } from "./topicPlanner";
import { checkYouTubeVisibility } from "./youtube";
import { SCHEDULE_GRACE_MS } from "./youtubeVisibility";
import { queueSceneClip } from "./wan2gp";

/**
 * The autopilot. A GitHub Actions workflow calls `autopilotTick` repeatedly; each call does at
 * most ONE unit of work (well inside a serverless time limit) and says whether more remains:
 *
 *   0. housekeeping: fail renders that stopped reporting, move videos that missed their slot to
 *      the next free one (keeping their files), prune the activity log
 *   1. dispatch     an autopilot video whose assets are complete (or retry a failed render)
 *   2. fill         one missing voice/visual on an autopilot video
 *   3. script       an autopilot video that has only a topic
 *   4. verify       a published video whose slot has passed really went live (not locked private)
 *   5. plan         a new video for the earliest open slot inside a channel's lead window
 *
 * Between the daily/weekly reviews and the autopilot work, the Growth Lab mastermind (mastermind.ts)
 * re-plans one channel at a time every few hours, on every channel that has it on.
 *
 * Work is taken in deadline order (earliest slot first) and finished before new work starts.
 * The autopilot only ever touches projects it created, and gives up on one after
 * MAX_AUTOPILOT_FAILURES so a broken project can't burn free quotas forever. An outside service
 * refusing (outage, rate limit, payment wall) is not counted: the project waits PROVIDER_RETRY_MS
 * and is tried again, since that kind of failure clears up on its own.
 */

export const MAX_AUTOPILOT_FAILURES = 3;
/** A Flow clip is asked for again this many times before its failure counts against the video. */
export const MAX_FLOW_RETRIES = 5;
/** How long a project waits after an outside service refused before autopilot tries it again. */
export const PROVIDER_RETRY_MS = 60 * 60 * 1000;
export const STALE_RENDER_MS = 3 * 60 * 60 * 1000;
/** After a video gives up, stop planning new ones on that channel for a while (circuit breaker). */
export const PLANNING_PAUSE_MS = 12 * 60 * 60 * 1000;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const VERIFY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type TickAction = "clipped" | "repaired" | "mastermind" | "packaged" | "reviewed" | "analyzed" | "published" | "dispatched" | "filled" | "scripted" | "verified" | "planned" | "replanned" | "waiting" | "error" | "idle";

export interface TickResult {
  action: TickAction;
  message: string;
  more: boolean;
  projectId?: string;
  channelId?: string;
  swept: number;
}

type AutopilotChannel = Pick<
  Channel,
  | "id"
  | "name"
  | "niche"
  | "targetAudience"
  | "language"
  | "defaultFormat"
  | "defaultPrivacy"
  | "defaultScriptPrompt"
  | "postingCron"
  | "postingTimezone"
  | "isActive"
  | "autopilotReview"
  | "autopilotLeadHours"
  | "autopilotVisualSource"
  | "topicBacklog"
  | "learnFromAnalytics"
  | "performanceNotes"
  | "autoLabs"
  | "growthGoal"
  | "mastermind"
  | "mastermindNotes"
  | "flowHookClips"
  | "flowOnly"
> &
  Partial<Pick<Channel, "backgroundMusic">>;

type WorkProject = Pick<VideoProject, "id" | "channelId" | "status" | "topic" | "title" | "autopilotFailures" | "scheduledFor"> & {
  autopilotRetryAt?: Date | null;
  labsAppliedAt?: Date | null;
  musicUrl?: string | null;
  scenes: (Pick<Scene, "id" | "sceneIndex" | "locked" | "voiceAudioUrl" | "imageUrl" | "videoClipUrl" | "durationSeconds"> &
    Partial<Pick<Scene, "aiClipEngine" | "aiClipStatus" | "aiClipUpdatedAt" | "aiClipPrompt" | "aiClipRequestId" | "plan" | "clipKey" | "narrationText">>)[];
};

/** How long a render waits for the Pinterest worker before going out with the placeholder image. */
export const PINTEREST_WAIT_MS = 2 * 60 * 60 * 1000;

function autopilotVisualSource(source: VisualSource, videoOnly = false): "POLLINATIONS" | "PEXELS" | "PINTEREST" {
  // Real video only searches the licensed libraries; Pinterest's videos are mostly copyrighted.
  if (videoOnly) return "PEXELS";
  if (source === VisualSource.PEXELS || source === VisualSource.PINTEREST) return source;
  return "POLLINATIONS";
}

/** Videos are made this many days ahead (AUTOPILOT_BUFFER_DAYS, default 3), so a bad day never leaves a slot empty. */
export function bufferHours(): number {
  const days = Number(optionalEnv("AUTOPILOT_BUFFER_DAYS", "3"));
  return Number.isFinite(days) && days > 0 ? days * 24 : 0;
}

/** At most this many videos a day per channel (DAILY_VIDEO_LIMIT, default 1; 0 = no limit). */
export function dailyVideoLimit(): number {
  const n = Number(optionalEnv("DAILY_VIDEO_LIMIT", "1"));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1;
}

/** Autopilot videos use real video only (footage, stock clips, Pinterest), never pictures, unless VIDEO_ONLY=off. */
export function videoOnlyEnabled(): boolean {
  return optionalEnv("VIDEO_ONLY", "on") !== "off";
}

/** A video whose scenes can't all get a real clip is given a new topic, at most this many times. */
export const MAX_TOPIC_SWITCHES = 3;

/**
 * How long a render waits for the Google Flow worker (on the operator's computer, which may be
 * asleep) before going out with the hook's still image instead.
 */
export const FLOW_WAIT_MS = 4 * 60 * 60 * 1000;

/** A Flow clip being generated is waited for this long at most (the worker's claim expires then). */
const FLOW_RUNNING_WAIT_MS = 45 * 60 * 1000;

/**
 * A Pinterest search or Flow clip is still in flight (and recent), so a scene's visual is about to
 * change. A queued Flow clip is only worth waiting for while a worker is there to make it.
 */
function awaitingPinterest(p: WorkProject, now: Date, flowReady: boolean, flowOnly = false): boolean {
  return p.scenes.some((s) => {
    // Flow-only channels never fall back to a still, so a clip in flight is always waited for.
    if (flowOnly && s.aiClipEngine === "FLOW") return s.aiClipStatus === "QUEUED" || s.aiClipStatus === "RUNNING";
    const since = now.getTime() - (s.aiClipUpdatedAt?.getTime() ?? 0);
    if (s.aiClipEngine === "PINTEREST") return (s.aiClipStatus === "QUEUED" || s.aiClipStatus === "RUNNING") && since < PINTEREST_WAIT_MS;
    if (footagePending(s, now.getTime())) return true;
    if (s.aiClipEngine === "FLOW") {
      if (s.aiClipStatus === "RUNNING") return since < FLOW_RUNNING_WAIT_MS;
      if (s.aiClipStatus === "QUEUED") return flowReady && since < FLOW_WAIT_MS;
    }
    return false;
  });
}

async function log(level: "info" | "error", action: string, message: string, ids: { channelId?: string; projectId?: string } = {}) {
  await prisma.autopilotEvent.create({ data: { level, action, message, ...ids } });
}

/** Renders that stopped reporting (runner died, workflow never started) become FAILED. */
async function sweepStaleRenders(now: Date): Promise<number> {
  const stale = await prisma.videoProject.findMany({
    where: {
      status: { in: [ProjectStatus.QUEUED_FOR_RENDER, ProjectStatus.RENDERING] },
      updatedAt: { lt: new Date(now.getTime() - STALE_RENDER_MS) },
    },
    select: { id: true, channelId: true, status: true },
  });
  let swept = 0;
  for (const project of stale) {
    const { count } = await prisma.videoProject.updateMany({
      where: { id: project.id, status: project.status },
      data: {
        status: ProjectStatus.FAILED,
        lastError:
          project.status === ProjectStatus.QUEUED_FOR_RENDER
            ? "No GitHub runner picked up this render for 3 hours. Is render-video.yml on the default branch with its secrets set?"
            : "The GitHub runner stopped reporting for 3 hours. Check the Actions log, then dispatch again.",
      },
    });
    if (count) {
      swept++;
      await log("error", "swept", `Render timed out (${project.status}) and was marked failed.`, { channelId: project.channelId, projectId: project.id });
    }
  }
  await prisma.autopilotEvent.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - EVENT_RETENTION_MS) } } });
  return swept;
}

/** An outside service refused: wait and retry later, without using up one of the project's attempts. */
async function postpone(project: WorkProject, step: string, error: unknown, now: Date): Promise<string> {
  const retryAt = new Date(now.getTime() + PROVIDER_RETRY_MS);
  await prisma.videoProject.update({ where: { id: project.id }, data: { autopilotRetryAt: retryAt, lastError: null } });
  const summary = `${label(project)}: ${step.toLowerCase()} is waiting on an outside service (${errorMessage(error).slice(0, 200)}). Trying again after ${retryAt.toISOString().slice(11, 16)} UTC.`;
  await log("info", "waiting", summary, { channelId: project.channelId, projectId: project.id });
  return summary;
}

const isProviderError = (error: unknown) => error instanceof PipelineError && error.code === "PROVIDER";

/** Count a failure; on the last allowed one, park the project as FAILED for an operator. */
async function recordFailure(project: WorkProject, step: string, error: unknown): Promise<string> {
  const failures = project.autopilotFailures + 1;
  const giveUp = failures >= MAX_AUTOPILOT_FAILURES;
  const message = `${step} failed: ${errorMessage(error)}`;
  await prisma.videoProject.update({
    where: { id: project.id },
    data: {
      autopilotFailures: failures,
      lastError: giveUp ? `Autopilot stopped after ${failures} failed attempts. Last error: ${message}` : message,
      ...(giveUp ? { status: ProjectStatus.FAILED } : {}),
    },
  });
  const summary = giveUp ? `${message} Autopilot gave up; it's waiting for you in the studio.` : `${message} (attempt ${failures} of ${MAX_AUTOPILOT_FAILURES})`;
  await log("error", "error", `"${project.title ?? project.topic}": ${summary}`, { channelId: project.channelId, projectId: project.id });
  return summary;
}

const label = (p: WorkProject) => `"${p.title ?? p.topic}"`;

function findWork(projects: WorkProject[], channels: Map<string, AutopilotChannel>, now: Date, flowReady = false) {
  const complete = (p: WorkProject) => p.scenes.length > 0 && p.scenes.every(sceneHasAssets);
  projects = projects.filter((p) => !p.autopilotRetryAt || p.autopilotRetryAt.getTime() <= now.getTime());
  for (const p of projects) {
    const channel = channels.get(p.channelId)!;
    // Flow-only videos go to Flow as soon as every scene is voiced: Flow makes all the visuals.
    const voiced = p.scenes.length > 0 && p.scenes.every((s) => s.voiceAudioUrl);
    if (channel.flowOnly && (p.status === ProjectStatus.ASSETS_READY || (p.status === ProjectStatus.SCRIPTED && voiced))) {
      // Every scene a Flow clip: plan the shots (even while some are in flight), retry any that failed, and render only when all exist.
      if (p.scenes.some((s) => needsFlowShot(s))) return { kind: "flowscenes" as const, project: p, channel };
      const failed = p.scenes.filter((s) => s.aiClipEngine === "FLOW" && s.aiClipStatus === "FAILED" && !s.locked);
      if (failed.length) return { kind: "flowretry" as const, project: p, channel, sceneIds: failed.map((s) => s.id) };
    }
    if (awaitingPinterest(p, now, flowReady, channel.flowOnly)) continue;
    if (channel.flowOnly && p.status === ProjectStatus.SCRIPTED && voiced) continue; // clips still on their way
    if (channel.flowOnly && p.status === ProjectStatus.ASSETS_READY) {
      // Only real Flow clips count: a stand-in stock clip or image never reaches a Flow-only video.
      if (!p.scenes.every((s) => isFlowClip(s) || s.locked)) continue;
    }
    // Google Flow on and a worker there to make it: Script Lab plans the hook clip once, before the video renders.
    if (flowReady && p.status === ProjectStatus.ASSETS_READY && channel.flowHookClips && needsFlowPlan(p.scenes[0] as Parameters<typeof needsFlowPlan>[0])) {
      return { kind: "flowplan" as const, project: p, channel };
    }
    // Real-video quality steps, before the video is packaged and rendered (not on Flow-only channels).
    if (p.status === ProjectStatus.ASSETS_READY && !channel.flowOnly && videoOnlyEnabled()) {
      if (qualityGateEnabled() && scenesToPrecheck(p.scenes.map((s) => ({ ...s, narrationText: s.narrationText ?? "" }))).length) return { kind: "precheck" as const, project: p, channel };
      const quiet = p.scenes.find((s) => !s.locked && s.videoClipUrl && !readPlan(s.plan).soundChecked);
      if (quiet) return { kind: "sound" as const, project: p, channel, sceneId: quiet.id };
      if (channel.backgroundMusic !== false && p.musicUrl === null) return { kind: "music" as const, project: p, channel };
    }
    // Creator Labs package the video (title, SEO, chapters) once, before it renders.
    if (p.status === ProjectStatus.ASSETS_READY && channel.autoLabs && !p.labsAppliedAt) return { kind: "package" as const, project: p, channel };
    if (p.status === ProjectStatus.ASSETS_READY && !channel.autopilotReview) return { kind: "dispatch" as const, project: p, channel };
    // A failed render (not a failed script or asset step) is retried while attempts remain.
    if (p.status === ProjectStatus.FAILED && !channel.autopilotReview && complete(p)) return { kind: "dispatch" as const, project: p, channel };
  }
  // Real footage first: before any image is made, look for footage we may use for the scenes.
  if (footageEnabled()) {
    for (const p of projects) {
      const ch = channels.get(p.channelId)!;
      if (p.status === ProjectStatus.SCRIPTED && !ch.flowOnly && needsFootagePlan(p.scenes)) return { kind: "footage" as const, project: p, channel: ch };
    }
  }
  for (const p of projects) {
    if (p.status !== ProjectStatus.SCRIPTED && p.status !== ProjectStatus.FAILED) continue;
    const ch = channels.get(p.channelId)!;
    const scene = p.scenes.find((s) => !s.locked && (ch.flowOnly ? !s.voiceAudioUrl : sceneNeedsFill(s)));
    if (scene) return { kind: "fill" as const, project: p, channel: ch, sceneId: scene.id };
  }
  for (const p of projects) {
    if (p.status === ProjectStatus.DRAFT) return { kind: "script" as const, project: p, channel: channels.get(p.channelId)! };
  }
  return null;
}

/**
 * A scheduled autopilot video whose slot has passed but whose visibility was last read before it
 * should have gone live. YouTube only flips it public at the slot, so that is when a lock shows.
 */
async function findVideoToVerify(channelIds: string[], now: Date) {
  const liveBy = new Date(now.getTime() - SCHEDULE_GRACE_MS);
  const candidates = await prisma.videoProject.findMany({
    where: {
      autopilot: true,
      channelId: { in: channelIds },
      status: ProjectStatus.PUBLISHED,
      youtubeLocked: false,
      privacy: { not: "PRIVATE" },
      scheduledFor: { gte: new Date(now.getTime() - VERIFY_WINDOW_MS), lte: liveBy },
    },
    orderBy: { scheduledFor: "asc" },
    take: 20,
    select: { id: true, channelId: true, title: true, topic: true, scheduledFor: true, youtubeCheckedAt: true },
  });
  return candidates.find((p) => !p.youtubeCheckedAt || p.youtubeCheckedAt.getTime() < p.scheduledFor!.getTime() + SCHEDULE_GRACE_MS) ?? null;
}

/**
 * Channels whose latest autopilot video gave up recently. Planning more would only stack up
 * failures behind a systemic problem (bad API key, full quota), so wait for an operator.
 */
async function pausedChannels(channels: AutopilotChannel[], now: Date): Promise<Set<string>> {
  const recent = await prisma.videoProject.findMany({
    where: {
      autopilot: true,
      channelId: { in: channels.map((c) => c.id) },
      autopilotFailures: { gte: MAX_AUTOPILOT_FAILURES },
      updatedAt: { gte: new Date(now.getTime() - PLANNING_PAUSE_MS) },
    },
    select: { channelId: true },
  });
  return new Set(recent.map((p) => p.channelId));
}

/** Each channel's earliest open slot inside its production lead window, soonest first. */
async function findSlotsToPlan(channels: AutopilotChannel[], now: Date) {
  const scheduled = await prisma.videoProject.findMany({
    where: { channelId: { in: channels.map((c) => c.id) }, scheduledFor: { gte: now } },
    select: { channelId: true, scheduledFor: true },
  });
  const due: Array<{ channel: AutopilotChannel; slot: Date }> = [];
  for (const channel of channels) {
    if (!channel.postingCron || !isValidCron(channel.postingCron)) continue;
    const taken = scheduled.filter((p) => p.channelId === channel.id).map((p) => p.scheduledFor!);
    const slot = firstFreeSlotPerDay(channel, taken, dailyVideoLimit(), now);
    const lead = Math.max(channel.autopilotLeadHours, bufferHours());
    if (slot && slot.getTime() <= now.getTime() + lead * 3_600_000) due.push({ channel, slot });
  }
  return due.sort((a, b) => a.slot.getTime() - b.slot.getTime());
}

interface PlannedTopic {
  topic: string;
  source: string;
  footage: FootageSource[];
  viewer?: { eventId: string; request: ViewerRequest };
}

/** Save what the new project was planned from: the gameplay chosen for it, the viewer request it answers. */
async function rememberPlan(projectId: string, channelId: string, plan: PlannedTopic): Promise<void> {
  await rememberFootage(projectId, channelId, plan.footage);
  if (plan.viewer) await markRequestPlanned(plan.viewer.eventId, plan.viewer.request, projectId);
}

async function nextTopic(
  channel: AutopilotChannel & { youtubeChannelId?: string | null },
  avoid: string[] = [],
  now: Date = new Date(),
): Promise<PlannedTopic> {
  const backlog = (channel.topicBacklog ?? "").split("\n").map((t) => t.trim());
  const index = backlog.findIndex(Boolean);
  if (index >= 0) {
    const topic = backlog[index];
    const rest = backlog.filter((_, i) => i !== index).join("\n").trim();
    await prisma.channel.update({ where: { id: channel.id }, data: { topicBacklog: rest || null } });
    return { topic, source: "your topic backlog", footage: [] };
  }
  const recent = await prisma.videoProject.findMany({
    where: { channelId: channel.id },
    orderBy: { createdAt: "desc" },
    take: 40,
    select: { topic: true, title: true, createdAt: true, publishedAt: true, viewCount: true },
  });
  const guard = topicGuard(recent, channel.niche);
  // A viewer asked for a video in the comments: that comes first (most liked request first).
  const viewer = (await nextViewerRequest(channel.id, now).catch(() => null)) ?? undefined;
  // Game channels: find gameplay first, and pick a topic that footage can show.
  const library =
    footageEnabled() && (await isGameWorld(channel, now))
      ? await findGameplayLibrary({ id: channel.id, niche: channel.niche, youtubeChannelId: channel.youtubeChannelId ?? null }, now).catch(() => [] as FootageSource[])
      : [];
  const request = {
    today: now.toISOString().slice(0, 10),
    footage: library.length ? footageMenu(library) : undefined,
    viewerRequest: viewer?.request.request,
    niche: channel.niche,
    targetAudience: channel.targetAudience,
    language: channel.language,
    format: channel.defaultFormat,
    channelPrompt: channel.defaultScriptPrompt,
    performanceNotes: channel.learnFromAnalytics ? channel.performanceNotes : null,
    growth: growthBrief("topic", channel.growthGoal, channel.mastermind ? channel.mastermindNotes : null),
    trends: await latestTrendBrief(channel.id).catch(() => null),
    tiredWords: viewer ? [] : guard.tired,
    winners: guard.winners,
    experiment: viewer ? false : guard.experiment,
    recentTopics: [...avoid, ...recent.flatMap((p) => [p.title, p.topic].filter((t): t is string => Boolean(t)))],
  };
  // Gemini gets a second round when it keeps reaching for a banned subject.
  const { topic, footage } = await proposeTopic(request).catch((error) => {
    if (/overdone subject|which gameplay/.test(errorMessage(error))) return proposeTopic(request);
    throw error;
  });
  const chosen = (footage ?? []).map((n) => library[n - 1]).filter((s): s is FootageSource => Boolean(s));
  const base = viewer ? `a viewer's comment (${viewer.request.author || "viewer"}: "${viewer.request.request}")` : guard.experiment ? "Gemini (experiment: a new subject)" : "Gemini";
  const source = `${base}${chosen.length ? `, shown with ${chosen.length} gameplay video${chosen.length === 1 ? "" : "s"}` : ""}`;
  return { topic, source, footage: chosen, viewer };
}

/**
 * No real video exists for one of the video's scenes: start the same slot over on a new topic
 * (script, footage and clips again) instead of filling the gap with a picture.
 */
async function switchTopic(project: WorkProject, channel: AutopilotChannel): Promise<string> {
  const switches = await prisma.autopilotEvent.count({ where: { projectId: project.id, action: "topicswitch" } });
  if (switches >= MAX_TOPIC_SWITCHES) {
    throw new Error(`No real video found for ${MAX_TOPIC_SWITCHES + 1} topics in a row; add allowed creators (Clips, Creators) or a stock video key, or pick a topic by hand.`);
  }
  const old = project.title ?? project.topic;
  await releaseRequests(project.id, channel.id).catch(() => undefined);
  const plan = await nextTopic(channel, [project.topic, project.title].filter((t): t is string => Boolean(t)));
  const { topic, source } = plan;
  await prisma.scene.deleteMany({ where: { projectId: project.id } });
  await prisma.videoProject.update({
    where: { id: project.id },
    data: { topic, title: null, description: null, tags: [], script: Prisma.DbNull, status: ProjectStatus.DRAFT, labsAppliedAt: null, lastError: null },
  });
  await rememberPlan(project.id, channel.id, plan);
  const message = `"${old}": no real video found for every scene, so the slot moves to a new topic from ${source}: "${topic}" (switch ${switches + 1} of ${MAX_TOPIC_SWITCHES}).`;
  await log("info", "topicswitch", message, { projectId: project.id, channelId: channel.id });
  return message;
}

/**
 * Real video only: autopilot videos that aren't on YouTube yet but have a scene with a picture
 * instead of a clip get those scenes cleared (and the video reopened), so the fill finds real
 * clips. Flow-only channels and locked scenes are left alone. Returns the videos it reopened.
 */
export async function redoPictureVideos(): Promise<string[]> {
  if (!videoOnlyEnabled()) return [];
  const projects = await prisma.videoProject.findMany({
    where: {
      autopilot: true,
      youtubeVideoId: null,
      status: { in: [ProjectStatus.SCRIPTED, ProjectStatus.ASSETS_READY, ProjectStatus.RENDERED, ProjectStatus.FAILED] },
      channel: { flowOnly: false },
      scenes: { some: { locked: false, videoClipUrl: null, imageUrl: { not: null } } },
    },
    select: { id: true, title: true, topic: true, scenes: { where: { locked: false, videoClipUrl: null, imageUrl: { not: null } }, select: { id: true } } },
    take: 10,
  });
  const names: string[] = [];
  for (const p of projects) {
    await prisma.scene.updateMany({ where: { id: { in: p.scenes.map((s) => s.id) } }, data: { imageUrl: null, visualSource: VisualSource.PEXELS } });
    await prisma.videoProject.update({
      where: { id: p.id },
      data: { status: ProjectStatus.SCRIPTED, renderedVideoUrl: null, thumbnailUrl: null, qualityScore: null, autopilotFailures: 0, autopilotRetryAt: null, lastError: null },
    });
    names.push(`"${p.title ?? p.topic}": ${p.scenes.length} scene${p.scenes.length === 1 ? "" : "s"}`);
  }
  return names;
}

let officerError: string | null = null;

/** One line on the Google Flow queue for the run log: counts, what's running, and why anything failed. */
async function flowQueueLine(now: Date): Promise<string | null> {
  const scenes = await prisma.scene.findMany({
    where: { aiClipEngine: "FLOW", aiClipStatus: { in: ["QUEUED", "RUNNING", "FAILED"] } },
    select: { sceneIndex: true, aiClipStatus: true, aiClipError: true, aiClipUpdatedAt: true, aiClipRequestId: true, project: { select: { title: true, topic: true, status: true } } },
  });
  if (!scenes.length) return null;
  const count = (st: string) => scenes.filter((s) => s.aiClipStatus === st).length;
  const running = scenes.find((s) => s.aiClipStatus === "RUNNING");
  const failed = scenes.filter((s) => s.aiClipStatus === "FAILED").slice(0, 3);
  const name = (s: (typeof scenes)[number]) => `"${(s.project.title ?? s.project.topic).slice(0, 40)}" scene ${s.sceneIndex + 1}`;
  const worker = await flowWorkerStatus(now);
  return [
    `Flow queue: ${count("QUEUED")} queued, ${count("RUNNING")} running, ${count("FAILED")} failed; worker ${worker.online ? `online${worker.creditsLeft !== null ? `, ${worker.creditsLeft} credits left` : ""}` : "offline"}`,
    running ? `making ${name(running)} since ${running.aiClipUpdatedAt?.toISOString().slice(11, 16)} UTC` : "",
    ...failed.map((s) => `${name(s)} failed (${s.aiClipRequestId ?? "retry:0"}, project ${s.project.status}): ${(s.aiClipError ?? "").slice(0, 200)}`),
  ]
    .filter(Boolean)
    .join(" | ");
}

export async function autopilotTick(now: Date = new Date()): Promise<TickResult> {
  officerError = null;
  // Proof of life for the health check, and an hourly check that emails new problems. Never blocks a step.
  await recordAutopilotHeartbeat(now).catch((error) => console.error("Heartbeat failed", error));
  await runHealthCheck(now).catch((error) => console.error("Health check failed", error));
  // Once a day: new gaming campaigns on Content Rewards, emailed to the operator.
  await runCampaignScout(now).catch((error) => console.error("Campaign scout failed", error));
  // Once a day: what wins in each channel's niche right now, for the topic planner.
  await runTrendRadar(now).catch((error) => console.error("Trend radar failed", error));
  await runViewerRequests(now).catch((error) => console.error("Viewer requests failed", error));
  // Footage waiting with no worker on it: start the footage worker again.
  await nudgeFootageWorker(now).catch((error) => console.error("Footage worker nudge failed", error));
  const result = await tick(now);
  // Idle runs report the Flow queue, so a stuck clip and its reason show in the run's log.
  if (result.action === "idle") {
    const line = await flowQueueLine(now).catch((error) => `Flow queue unavailable: ${errorMessage(error)}`);
    if (line) result.message = `${result.message} ${line}`;
  }
  // An officer failure is otherwise only in the server log: surface it in the run's own log.
  return officerError ? { ...result, message: `${result.message} [${officerError}]` } : result;
}

async function tick(now: Date): Promise<TickResult> {
  const swept = await sweepStaleRenders(now);
  // Before publishing or planning, so a missed video takes the next slot instead of a new one.
  await rescheduleOverdue(now, MAX_AUTOPILOT_FAILURES);
  // Videos that kept failing for days hold no finished work: clear them so fresh ones take their slots.
  await autoTrashStale(now).catch((error) => console.error("Auto-trash failed", error));
  // The mastermind's officer revives or replaces anything that stopped, before any work is picked.
  try {
    const officer = await runOfficer(MAX_AUTOPILOT_FAILURES, now);
    if (officer.resolved.length || officer.open.length) {
      const message = `Mastermind officer: ${[...officer.resolved, ...officer.open.map((o) => `needs you: ${o}`)].join("; ")}.`.slice(0, 1500);
      await log(officer.open.length ? "error" : "info", "officer", message);
      // Reported as its own step, so the run's log shows what was repaired.
      if (officer.resolved.length) return { action: "repaired", message, more: true, swept };
    }
  } catch (error) {
    console.error("Mastermind officer failed", error);
    officerError = `Mastermind officer failed: ${errorMessage(error).slice(0, 300)}`;
  }
  await pollMuapiClips(undefined, now).catch((error) => console.error("Muapi poll failed", error));
  // Unpublished autopilot videos still holding pictures go back for real clips.
  const redone = await redoPictureVideos().catch((error) => {
    console.error("Picture sweep failed", error);
    return [];
  });
  if (redone.length) {
    const message = `Real video only: ${redone.length} unpublished video${redone.length === 1 ? "" : "s"} still had pictures and will get real clips (${redone.join("; ").slice(0, 600)}).`;
    await log("info", "redo", message);
    return { action: "repaired", message, more: true, swept };
  }

  // A finished autopilot render is watched by Gemini before it may be published.
  const toCheck = await findVideoToReview(now);
  if (toCheck) {
    const ids = { projectId: toCheck.id, channelId: toCheck.channelId };
    const name = `"${toCheck.title ?? toCheck.topic}"`;
    try {
      const r = await reviewRenderedProject(toCheck.id);
      const message = r.passed
        ? `${name} passed the quality check (${r.summary.slice(0, 400)}).`
        : r.gaveUp
          ? `${name} failed the quality check and won't be published automatically (${r.summary.slice(0, 400)}). It's in the studio for you.`
          : `${name} scored ${r.score}/100; scenes ${r.redo.map((i) => i + 1).join(", ")} get new clips and it renders again.`;
      // A low score that gets new clips is the gate doing its job, not a failure: only giving up alerts.
      await log(r.gaveUp ? "error" : "info", "quality", message, ids);
      return { action: "reviewed", message, more: true, swept, ...ids };
    } catch (error) {
      // Gemini or storage refused: try again in an hour, the video stays rendered.
      await prisma.videoProject.update({ where: { id: toCheck.id }, data: { autopilotRetryAt: new Date(now.getTime() + PROVIDER_RETRY_MS) } });
      const message = `${name}: quality check waiting (${errorMessage(error).slice(0, 300)}).`;
      await log("error", "quality", message, ids);
      return { action: "waiting", message, more: true, swept, ...ids };
    }
  }

  // Rendered videos waiting for YouTube go first: on auto-publish channels they shouldn't sit idle,
  // whether or not the channel also runs the autopilot.
  const toPublish = await findVideoToAutoPublish(now);
  if (toPublish) {
    const ids = { projectId: toPublish.id, channelId: toPublish.channelId };
    const name = `"${toPublish.title ?? toPublish.topic}"`;
    try {
      const { youtubeVideoId, locked } = await publishRenderedProject(toPublish.id, now);
      const message = `${name} published to YouTube (https://youtu.be/${youtubeVideoId})${locked ? ", but YouTube kept it private" : ""}.`;
      await log(locked ? "error" : "info", "published", message, ids);
      if (!locked) await remindCampaignSubmit(toPublish.id, youtubeVideoId).catch((error) => console.error("Campaign reminder failed", error));
      return { action: "published", message, more: true, swept, ...ids };
    } catch (error) {
      const message = `${name} could not be published: ${errorMessage(error)}`;
      await log("error", "published", message, ids);
      return { action: "error", message, more: true, swept, ...ids };
    }
  }

  // Once a day per channel: read YouTube stats and relearn what makes its videos work.
  const toAnalyze = await findChannelToAnalyze(now);
  if (toAnalyze) {
    const ids = { channelId: toAnalyze.id };
    try {
      const { updated, notes } = await analyzeChannel(toAnalyze, now);
      const message = notes
        ? `${toAnalyze.name}: stats refreshed for ${updated} video${updated === 1 ? "" : "s"}; lessons updated for future videos.`
        : `${toAnalyze.name}: stats refreshed for ${updated} video${updated === 1 ? "" : "s"}; lessons start once 3 videos are 2+ days old.`;
      await log("info", "analyzed", message, ids);
      return { action: "analyzed", message, more: true, swept, ...ids };
    } catch (error) {
      const message = `${toAnalyze.name}: performance analysis failed: ${errorMessage(error)}`;
      await log("error", "analyzed", message, ids);
      return { action: "error", message, more: true, swept, ...ids };
    }
  }

  // Weekly per channel: Growth Lab's audit, viral and plan; their topic ideas join the backlog.
  const toReview = await findChannelForGrowthReview(now);
  if (toReview) {
    const ids = { channelId: toReview.id };
    const { ran, failed, added } = await runGrowthReview(toReview, now);
    const message = `${toReview.name}: weekly Growth Lab review (${ran.join(", ") || "nothing ran"})${added.length ? `; ${added.length} new topic${added.length === 1 ? "" : "s"} added to the backlog` : ""}${failed.length ? `; skipped ${failed.join("; ").slice(0, 200)}` : ""}.`;
    await log(ran.length ? "info" : "error", "reviewed", message, ids);
    return { action: "reviewed", message, more: true, swept, ...ids };
  }

  // Every few hours per channel, autopilot or not: the Growth Lab mastermind re-plans the channel.
  const toMaster = await findChannelForMastermind(now);
  if (toMaster) {
    const ids = { channelId: toMaster.id };
    try {
      const r = await runMastermind(toMaster, now);
      const message = `${toMaster.name}: Growth Lab mastermind ${r.applied.length ? `changed ${r.applied.length} video${r.applied.length === 1 ? "" : "s"} (${r.applied.join("; ").slice(0, 400)})` : "kept every upcoming video"}${r.branding?.length ? `, ${r.branding.join(", ")}` : ""}${r.backlogAdded ? `, queued ${r.backlogAdded} topic${r.backlogAdded === 1 ? "" : "s"}` : ""}${r.requests ? `, and needs you for ${r.requests} thing${r.requests === 1 ? "" : "s"}` : ""}. ${r.diagnosis}`.slice(0, 1500);
      await log("info", "mastermind", message, ids);
      return { action: "mastermind", message, more: true, swept, ...ids };
    } catch (error) {
      const message = `${toMaster.name}: Growth Lab mastermind failed: ${errorMessage(error)}`;
      await log("error", "mastermind", message, ids);
      return { action: "error", message, more: true, swept, ...ids };
    }
  }

  const channels = await prisma.channel.findMany({ where: { autopilot: true, isActive: true } });
  if (channels.length === 0) return { action: "idle", message: "Autopilot is off on every channel.", more: false, swept };
  const byId = new Map(channels.map((c) => [c.id, c]));

  const projects = await prisma.videoProject.findMany({
    where: {
      autopilot: true,
      channelId: { in: [...byId.keys()] },
      autopilotFailures: { lt: MAX_AUTOPILOT_FAILURES },
      status: { in: [ProjectStatus.DRAFT, ProjectStatus.SCRIPTED, ProjectStatus.ASSETS_READY, ProjectStatus.FAILED] },
    },
    orderBy: [{ scheduledFor: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
    select: {
      id: true,
      channelId: true,
      status: true,
      topic: true,
      title: true,
      autopilotFailures: true,
      autopilotRetryAt: true,
      scheduledFor: true,
      labsAppliedAt: true,
      musicUrl: true,
      scenes: {
        orderBy: { sceneIndex: "asc" },
        select: {
          id: true,
          sceneIndex: true,
          plan: true,
          clipKey: true,
          narrationText: true,
          locked: true,
          voiceAudioUrl: true,
          imageUrl: true,
          videoClipUrl: true,
          durationSeconds: true,
          aiClipEngine: true,
          aiClipStatus: true,
          aiClipUpdatedAt: true,
          aiClipPrompt: true,
          aiClipRequestId: true,
        },
      },
    },
  });

  // Only ask about the Flow worker when a channel uses Flow; without a ready worker, Flow is skipped entirely.
  const flowReady = channels.some((c) => c.flowHookClips || c.flowOnly) ? (await flowWorkerStatus(now)).ready : false;
  const work = findWork(projects, byId, now, flowReady);
  if (work) {
    const { project, channel } = work;
    const ids = { projectId: project.id, channelId: channel.id };
    try {
      if (work.kind === "package") {
        const { applied, failed } = await packageProject(project.id, now);
        const message = `${label(project)}: Creator Labs applied ${applied.join(", ") || "nothing"}${failed.length ? ` (skipped: ${failed.join("; ").slice(0, 300)})` : ""}.`;
        await log(failed.length && !applied.length ? "error" : "info", "packaged", message, ids);
        return { action: "packaged", message, more: true, swept, ...ids };
      }
      if (work.kind === "precheck") {
        const { replaced, approved } = await precheckProject(project.id);
        const message = replaced.length
          ? `${label(project)}: clip check replaced ${replaced.length} scene${replaced.length === 1 ? "" : "s"} (${replaced.map((r) => `scene ${r.sceneIndex + 1}: ${r.reason}`).join("; ").slice(0, 600)}); ${approved} approved.`
          : `${label(project)}: clip check approved ${approved} scene${approved === 1 ? "" : "s"}.`;
        await log("info", "precheck", message, ids);
        return { action: "filled", message, more: true, swept, ...ids };
      }
      if (work.kind === "sound") {
        const r = await soundForScene(work.sceneId);
        const message = `${label(project)}: scene ${r.sceneIndex + 1} sound: ${r.ownSound ? "the clip's own sound" : r.effect ? `matched effect "${r.effect}"` : "no matching effect, kept quiet"}.`;
        await log("info", "sound", message, ids);
        return { action: "filled", message, more: true, swept, ...ids };
      }
      if (work.kind === "music") {
        const url = await musicForProject(project.id);
        const message = `${label(project)}: ${url ? "background music picked" : "no fitting background music found; the video goes without"}.`;
        await log("info", "music", message, ids);
        return { action: "filled", message, more: true, swept, ...ids };
      }
      if (work.kind === "flowscenes") {
        const { queued } = await planFlowScenes(project.id);
        const message = `${label(project)}: Script Lab wrote a cinematic shot list and queued ${queued} Google Flow clip${queued === 1 ? "" : "s"} for your Flow worker; the video renders once every scene is a Flow clip.`;
        await log("info", "flowplan", message, ids);
        return { action: "planned", message, more: true, swept, ...ids };
      }
      if (work.kind === "flowretry") {
        // Flow is flaky, so a failed clip is simply asked for again: each scene gets its own retries
        // (counted on the scene), and only a scene that keeps failing costs the video an attempt.
        // Read the worker's errors before re-queuing: queueing a clip clears them.
        const failedScenes = await prisma.scene.findMany({ where: { id: { in: work.sceneIds } }, select: { aiClipError: true } });
        const why = [...new Set(failedScenes.map((s) => s.aiClipError?.replace(/\s+/g, " ").slice(0, 220)).filter(Boolean))];
        const exhausted: string[] = [];
        for (const sceneId of work.sceneIds) {
          const scene = project.scenes.find((s) => s.id === sceneId);
          const retries = Number(/^retry:(\d+)$/.exec(scene?.aiClipRequestId ?? "")?.[1] ?? 0);
          if (retries >= MAX_FLOW_RETRIES) exhausted.push(sceneId);
          // Checkpoint: a prompt that failed twice is likely the problem (too long, refused, confusing),
          // so from the second retry Flow gets a fresh, plain prompt built from the scene itself.
          let prompt = scene?.aiClipPrompt ?? undefined;
          if (retries >= 1) {
            const fresh = await prisma.scene.findUnique({
              where: { id: sceneId },
              select: { sceneIndex: true, visualPrompt: true, narrationText: true, project: { select: { channel: { select: { mascotName: true, mascotLook: true } } } } },
            });
            const host = fresh?.project.channel;
            if (fresh) prompt = fallbackFlowShot(fresh, host?.mascotName && host.mascotLook ? { name: host.mascotName, look: host.mascotLook } : null);
          }
          await queueSceneClip(sceneId, prompt, "FLOW");
          await prisma.scene.update({ where: { id: sceneId }, data: { aiClipRequestId: `retry:${retries >= MAX_FLOW_RETRIES ? 0 : retries + 1}` } });
        }
        if (exhausted.length) await prisma.videoProject.update({ where: { id: project.id }, data: { autopilotFailures: { increment: 1 } } });
        // The worker runs on the operator's PC; its error is the only clue the cloud gets, so it goes
        // into the log where the health checks read it.
        const message = `${label(project)}: asked Google Flow again for ${work.sceneIds.length} scene${work.sceneIds.length === 1 ? "" : "s"} that failed${why.length ? ` (worker said: ${why.join(" | ")})` : ""}.`;
        await log("info", "flowplan", message, ids);
        return { action: "planned", message, more: true, swept, ...ids };
      }
      if (work.kind === "flowplan") {
        const plan = await planFlowHook(project.id);
        const message = plan.animate
          ? `${label(project)}: Script Lab planned a Google Flow clip for the hook and queued it for your Flow worker (${plan.reason}).`
          : `${label(project)}: Script Lab kept the hook's still image, saving Flow credits (${plan.reason}).`;
        await log("info", "flowplan", message, ids);
        return { action: "planned", message, more: true, swept, ...ids };
      }
      if (work.kind === "dispatch") {
        const retry = project.status === ProjectStatus.FAILED;
        // Rendering with the still now: a Flow clip still in the queue would only spend credits on a finished video.
        if (!channel.flowOnly) await dropQueuedFlowClips(project.id, "Rendered with the still image before a Flow worker picked this clip up.");
        await dispatchCloudRender(project.id);
        // Each re-render of a failed video uses one attempt, so a render that always fails stops.
        if (retry) await prisma.videoProject.update({ where: { id: project.id }, data: { autopilotFailures: { increment: 1 } } });
        const message = `${label(project)} sent to the cloud renderer${retry ? ` (retry ${project.autopilotFailures + 1} of ${MAX_AUTOPILOT_FAILURES})` : ""}.`;
        await log("info", "dispatched", message, ids);
        return { action: "dispatched", message, more: true, swept, ...ids };
      }
      if (work.kind === "footage") {
        const plan = await planFootage(project.id, now);
        const message = `${label(project)}: footage: ${plan.note}.`;
        await log("info", "footage", message, ids);
        return { action: "planned", message, more: true, swept, ...ids };
      }
      if (work.kind === "fill") {
        const videoOnly = !channel.flowOnly && videoOnlyEnabled();
        const result = await fillSceneAssets(work.sceneId, {
          visualSource: autopilotVisualSource(channel.autopilotVisualSource, videoOnly),
          voiceOnly: channel.flowOnly,
          ...(videoOnly ? { videoOnly } : {}),
        });
        if (result.noVideo) {
          const message = await switchTopic(project, channel);
          return { action: "replanned", message, more: true, swept, ...ids };
        }
        if (result.errors.length) {
          const message = result.errors.join("; ");
          throw result.providerOnly ? new PipelineError("PROVIDER", message) : new Error(message);
        }
        const message = `${label(project)}: scene ${result.sceneIndex + 1} got ${result.generated.join(" and ") || "nothing new"}.`;
        await log("info", "filled", message, ids);
        return { action: "filled", message, more: true, swept, ...ids };
      }
      const scripted = await generateProjectScript(project.id);
      const message = `${label({ ...project, title: scripted.title })}: script written, ${scripted.scenes.length} scenes.`;
      await log("info", "scripted", message, ids);
      return { action: "scripted", message, more: true, swept, ...ids };
    } catch (error) {
      const step = work.kind === "footage" ? "Footage search" : work.kind === "flowscenes" || work.kind === "flowretry" ? "Flow shot list" : work.kind === "flowplan" ? "Flow clip plan" : work.kind === "dispatch" ? "Render dispatch" : work.kind === "fill" ? "Asset generation" : work.kind === "package" ? "Creator Labs" : "Script writing";
      if (isProviderError(error)) {
        const message = await postpone(project, step, error, now);
        return { action: "waiting", message, more: true, swept, ...ids };
      }
      const message = await recordFailure(project, step, error);
      // Other projects may still progress; failure caps keep this from looping forever.
      return { action: "error", message, more: true, swept, ...ids };
    }
  }

  const toVerify = await findVideoToVerify([...byId.keys()], now);
  if (toVerify) {
    const ids = { projectId: toVerify.id, channelId: toVerify.channelId };
    const name = `"${toVerify.title ?? toVerify.topic}"`;
    try {
      const { visibility, locked } = await checkYouTubeVisibility(toVerify.id, now);
      const message = locked
        ? `${name} is still private on YouTube after its slot: YouTube locked the upload. Open it in the studio for why.`
        : visibility
          ? `${name} is ${visibility.privacyStatus} on YouTube.`
          : `${name} is no longer on YouTube.`;
      await log(locked || !visibility ? "error" : "info", "verified", message, ids);
      return { action: "verified", message, more: true, swept, ...ids };
    } catch (error) {
      // Recorded as checked so an unreachable channel isn't retried on every step.
      await prisma.videoProject.update({ where: { id: toVerify.id }, data: { youtubeCheckedAt: now } });
      const message = `Couldn't check ${name} on YouTube: ${errorMessage(error)}`;
      await log("error", "error", message, ids);
      return { action: "error", message, more: true, swept, ...ids };
    }
  }

  // Daily clips from approved creators: one creator per step, each at most once a day.
  const clip = await autoClipStep(now).catch((error) => ({ action: "error" as const, message: `Auto-clip failed: ${errorMessage(error)}`, channelId: undefined }));
  if (clip) {
    await log(clip.action === "error" ? "error" : "info", clip.action === "error" ? "error" : "clipped", clip.message, clip.channelId ? { channelId: clip.channelId } : {});
    return { action: clip.action === "error" ? "error" : "clipped", message: clip.message, more: true, swept, ...(clip.channelId ? { channelId: clip.channelId } : {}) };
  }

  const paused = await pausedChannels(channels, now);
  // A Flow-only channel makes one video at a time: its clips take days of free Flow credits.
  const flowOnlyIds = channels.filter((c) => c.flowOnly).map((c) => c.id);
  const busyFlow = flowOnlyIds.length
    ? await prisma.videoProject.findMany({
        where: { channelId: { in: flowOnlyIds }, status: { in: [ProjectStatus.DRAFT, ProjectStatus.SCRIPTED, ProjectStatus.ASSETS_READY] }, autopilotFailures: { lt: MAX_AUTOPILOT_FAILURES } },
        select: { channelId: true },
      })
    : [];
  const flowBusy = new Set(busyFlow.map((p) => p.channelId));
  const due = await findSlotsToPlan(channels.filter((c) => !paused.has(c.id) && !flowBusy.has(c.id)), now);
  if (due.length === 0) {
    const pausedNames = channels.filter((c) => paused.has(c.id)).map((c) => c.name);
    if (pausedNames.length) {
      return {
        action: "idle",
        message: `Planning paused for 12 hours on ${pausedNames.join(", ")}: the last autopilot video there needs attention in the studio.`,
        more: false,
        swept,
      };
    }
    const upcoming = channels
      .filter((c) => c.postingCron && isValidCron(c.postingCron))
      .map((c) => `${c.name}: production for the next open slot starts ${c.autopilotLeadHours}h before it`);
    return {
      action: "idle",
      message: upcoming.length ? `Nothing due yet. ${upcoming.join("; ")}.` : "Autopilot channels need a posting schedule.",
      more: false,
      swept,
    };
  }

  // Soonest slot first; a channel that can't be planned (e.g. no Gemini quota) doesn't block the rest.
  const failures: string[] = [];
  for (const { channel, slot } of due) {
    try {
      const plan = await nextTopic(channel, [], now);
      const { topic, source } = plan;
      const project = await prisma.videoProject.create({
        data: {
          channelId: channel.id,
          topic,
          format: channel.defaultFormat,
          privacy: channel.defaultPrivacy,
          scheduledFor: slot,
          autopilot: true,
        },
      });
      await rememberPlan(project.id, channel.id, plan);
      const message = `Planned "${topic}" (from ${source}) for ${formatSlot(slot, channel.postingTimezone)} on ${channel.name}.`;
      await log("info", "planned", message, { channelId: channel.id, projectId: project.id });
      return { action: "planned", message, more: true, swept, channelId: channel.id, projectId: project.id };
    } catch (error) {
      const message = `Couldn't plan the ${formatSlot(slot, channel.postingTimezone)} slot on ${channel.name}: ${errorMessage(error)}`;
      await log("error", "error", message, { channelId: channel.id });
      failures.push(message);
    }
  }
  // Nothing could be planned; retry on the next scheduled run rather than hammering Gemini now.
  return { action: "error", message: failures.join(" | "), more: false, swept };
}

/**
 * "Create a video now": plan one video immediately instead of waiting for a slot to enter the
 * lead window. It takes the channel's next free posting slot (or none, to publish as soon as it's
 * rendered) and the next topic, then the autopilot carries it through script, voice, visuals and
 * render. Channels without the autopilot get the project only; the studio opens it to finish.
 */
export async function createVideoNow(channelId: string, now: Date = new Date(), at?: Date) {
  const channel = await prisma.channel.findUnique({ where: { id: channelId } });
  if (!channel) throw new PipelineError("NOT_FOUND", `Channel ${channelId} not found.`);
  if (!channel.isActive) throw new PipelineError("CONFLICT", `Channel "${channel.name}" is paused. Turn it on in Channels first.`);

  const taken = await prisma.videoProject.findMany({
    where: { channelId, scheduledFor: { gte: now } },
    select: { scheduledFor: true },
  });
  let slot: Date | null;
  if (at) {
    // A specific slot picked on the dashboard's schedule.
    if (at.getTime() <= now.getTime()) throw new PipelineError("CONFLICT", "That slot has already passed.");
    if (taken.some((p) => Math.abs(p.scheduledFor!.getTime() - at.getTime()) < 60_000)) throw new PipelineError("CONFLICT", "That slot already has a video.");
    slot = at;
  } else {
    slot = firstFreeSlotPerDay(channel, taken.map((p) => p.scheduledFor!), dailyVideoLimit(), now);
  }
  const plan = await nextTopic(channel, [], now);
  const { topic, source } = plan;
  const project = await prisma.videoProject.create({
    data: {
      channelId,
      topic,
      format: channel.defaultFormat,
      privacy: channel.defaultPrivacy,
      scheduledFor: slot,
      autopilot: channel.autopilot,
    },
  });
  await rememberPlan(project.id, channelId, plan);
  const when = slot ? `for ${formatSlot(slot, channel.postingTimezone)}` : "to publish once rendered";
  await log("info", "planned", `Created "${topic}" (from ${source}) ${when} on ${channel.name}, on request.`, { channelId, projectId: project.id });
  return { projectId: project.id, topic, autopilot: channel.autopilot, slot };
}

/** "Make videos ahead": one video for each of the next `count` free posting slots, made right away. */
export async function createVideosAhead(channelId: string, count: number, now: Date = new Date()) {
  const created: Awaited<ReturnType<typeof createVideoNow>>[] = [];
  for (let i = 0; i < Math.min(Math.max(count, 1), 14); i++) created.push(await createVideoNow(channelId, now));
  return created;
}

/** Bookkeeping rows (data for other steps, not activity) stay out of the feed. */
const DATA_ACTIONS = ["footagehint", "visualworld", "viewerrequest"];

export async function recentAutopilotEvents(limit = 12) {
  return prisma.autopilotEvent.findMany({ where: { action: { notIn: DATA_ACTIONS } }, orderBy: { createdAt: "desc" }, take: limit });
}
