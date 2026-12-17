import { prisma } from "@/lib/prisma";
import { readPlan } from "./scenePlan";

/**
 * Which library clips a scene may not use:
 *  - any clip another scene of the same video uses (no repeats inside a video),
 *  - any clip used by another video in the last 7 days (REUSE_DAYS),
 *  - clips the quality check rejected for this scene.
 * Clips used before clip keys existed are matched by their URL.
 */

export const REUSE_DAYS = 7;
const DAY = 86_400_000;

export interface BanInput {
  projectId: string;
  sceneId: string;
  plan?: unknown;
}

export async function bannedClips(input: BanInput, now: Date = new Date()): Promise<Set<string>> {
  const since = new Date(now.getTime() - REUSE_DAYS * DAY);
  const [siblings, recentUses, recentScenes] = await Promise.all([
    prisma.scene.findMany({
      where: { projectId: input.projectId, id: { not: input.sceneId } },
      select: { clipKey: true, videoClipUrl: true },
    }),
    prisma.clipUsage.findMany({
      where: { usedAt: { gte: since }, projectId: { not: input.projectId } },
      select: { clipKey: true },
      take: 5000,
    }),
    // Older scenes (before clip keys) and clips whose usage row is gone: match by URL.
    prisma.scene.findMany({
      where: { updatedAt: { gte: since }, projectId: { not: input.projectId }, videoClipUrl: { not: null } },
      select: { clipKey: true, videoClipUrl: true },
      take: 5000,
    }),
  ]);
  const banned = new Set<string>();
  for (const s of [...siblings, ...recentScenes]) {
    if (s.clipKey) banned.add(s.clipKey);
    if (s.videoClipUrl) banned.add(s.videoClipUrl);
  }
  for (const u of recentUses) banned.add(u.clipKey);
  for (const key of readPlan(input.plan).rejected ?? []) banned.add(key);
  return banned;
}

/** Remember that a scene used a clip (starts its 7-day wait). */
export async function recordClipUse(input: { projectId: string; sceneId: string; clipKey: string }, now: Date = new Date()): Promise<void> {
  await prisma.clipUsage.createMany({
    data: [{ clipKey: input.clipKey, projectId: input.projectId, sceneId: input.sceneId, usedAt: now }],
    skipDuplicates: true,
  });
}
