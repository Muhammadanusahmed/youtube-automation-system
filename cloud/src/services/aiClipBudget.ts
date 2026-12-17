import { optionalEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";

/**
 * Daily limit on generated (paid) AI clips: AI_CLIPS_PER_DAY (default 6) over the last 24 hours,
 * across every channel. So that one video can't use up the day and leave the next videos without,
 * each video in production gets a fair share: the limit split over the videos being made, at
 * least one each. The video with the earliest slot asks first, because the autopilot works on the
 * soonest slot first.
 */

const DAY = 86_400_000;
const ENGINES = ["FLOW", "MUAPI"];

export function dailyAiClipLimit(): number {
  const n = Number(optionalEnv("AI_CLIPS_PER_DAY", "6"));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 6;
}

export interface BudgetCounts {
  limit: number;
  usedToday: number;
  usedByVideo: number;
  videosInProduction: number;
}

/** Pure rule, so it can be tested without a database. */
export function mayGenerate(c: BudgetCounts): boolean {
  if (c.limit <= 0 || c.usedToday >= c.limit) return false;
  const share = Math.max(1, Math.floor(c.limit / Math.max(1, c.videosInProduction)));
  return c.usedByVideo < share;
}

export async function aiClipAllowed(projectId: string, now: Date = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - DAY);
  const [usedToday, usedByVideo, videosInProduction] = await Promise.all([
    prisma.scene.count({ where: { aiClipEngine: { in: ENGINES }, aiClipUpdatedAt: { gte: since }, OR: [{ aiClipStatus: null }, { aiClipStatus: { in: ["QUEUED", "RUNNING"] } }] } }),
    prisma.scene.count({ where: { projectId, aiClipEngine: { in: ENGINES } } }),
    prisma.videoProject.count({ where: { autopilot: true, status: { in: ["DRAFT", "SCRIPTED", "ASSETS_READY"] } } }),
  ]);
  return mayGenerate({ limit: dailyAiClipLimit(), usedToday, usedByVideo, videosInProduction });
}
