import { z } from "zod";

/**
 * Real footage for a scene: a section of a YouTube video we may use (a creator who gave this
 * channel permission, or a Creative Commons upload). The planner stores the spec in the scene's
 * aiClipPrompt with aiClipEngine "FOOTAGE"; the footage worker (GitHub Actions) cuts it.
 * Kept free of server-only imports: the worker and the metadata builder read it too.
 */

export const FOOTAGE_ENGINE = "FOOTAGE";
export const FOOTAGE_PATH = "/api/clips/webhook/footage";
export const FOOTAGE_EVENT_TYPE = "footage-video";

export const FootageSpecSchema = z.object({
  videoId: z.string().regex(/^[\w-]{11}$/),
  start: z.number().min(0),
  end: z.number().positive(),
  focusX: z.number().min(0).max(1).default(0.5),
  /** "Name (url)" of the footage's owner, credited in the description. */
  credit: z.string().max(300),
  /** How the footage may be used: "permission" (the creator agreed) or "cc-by" (Creative Commons). */
  license: z.enum(["permission", "cc-by"]),
});
export type FootageSpec = z.infer<typeof FootageSpecSchema>;

export function parseFootageSpec(text: string | null | undefined): FootageSpec | null {
  if (!text) return null;
  try {
    const parsed = FootageSpecSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The description's credit lines for every footage source the finished scenes use. */
export function footageCredits(
  scenes: Array<{ aiClipEngine?: string | null; aiClipStatus?: string | null; aiClipPrompt?: string | null; videoClipUrl?: string | null }>,
): string[] {
  const lines = new Map<string, string>();
  for (const s of scenes) {
    // Delivered footage only: a failed or overdue request whose scene got stock footage instead isn't credited.
    if (s.aiClipEngine !== FOOTAGE_ENGINE || s.aiClipStatus || !s.videoClipUrl) continue;
    const spec = parseFootageSpec(s.aiClipPrompt);
    if (!spec) continue;
    const how = spec.license === "cc-by" ? "licensed under Creative Commons Attribution (CC BY)" : "used with the creator's permission";
    lines.set(spec.videoId, `Footage: ${spec.credit}, https://youtu.be/${spec.videoId}, ${how}.`);
  }
  return [...lines.values()];
}

/** How long a video waits for its footage before the scene falls back to stock footage. */
export const FOOTAGE_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * FOOTAGE_WAIT_HOURS overrides the wait, e.g. 48 when the footage worker runs on a laptop that is
 * often off: videos are made days ahead, so their scenes can wait for the laptop to come back.
 */
export function footageWaitMs(env: Record<string, string | undefined> = process.env): number {
  const hours = Number(env.FOOTAGE_WAIT_HOURS);
  return Number.isFinite(hours) && hours > 0 ? Math.min(hours, 168) * 3_600_000 : FOOTAGE_WAIT_MS;
}

/** The footage worker is about to deliver this scene's clip. */
export function footagePending(
  scene: { aiClipEngine?: string | null; aiClipStatus?: string | null; aiClipUpdatedAt?: Date | null },
  now: number = Date.now(),
): boolean {
  if (scene.aiClipEngine !== FOOTAGE_ENGINE || (scene.aiClipStatus !== "QUEUED" && scene.aiClipStatus !== "RUNNING")) return false;
  return now - (scene.aiClipUpdatedAt?.getTime() ?? 0) < footageWaitMs();
}
