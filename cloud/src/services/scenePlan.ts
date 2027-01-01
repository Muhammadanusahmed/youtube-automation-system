import { z } from "zod";

/**
 * The script's plan for one scene (Scene.plan): how to get its clip, what to search for, which
 * sound belongs to it and how to cut it. Gemini writes it with the script; the pipeline adds its
 * own bookkeeping (attempts, clips the quality check rejected). Every field is optional so scenes
 * written before plans existed still parse.
 */

export const VISUAL_MODES = ["find", "generate"] as const;
export const EDIT_MOVES = ["none", "zoom_in", "zoom_out", "slow_motion", "speed_up", "shake"] as const;
export const SPEAKERS = ["main", "second"] as const;

export type VisualMode = (typeof VISUAL_MODES)[number];
export type EditMove = (typeof EDIT_MOVES)[number];

export const ScenePlanSchema = z.object({
  visualMode: z.enum(VISUAL_MODES).optional(),
  searchQueries: z.array(z.string()).optional(),
  sound: z.string().optional(),
  speaker: z.enum(SPEAKERS).optional(),
  edit: z.enum(EDIT_MOVES).optional(),
  onScreenText: z.string().optional(),
  emphasis: z.array(z.string()).optional(),
  // Pipeline bookkeeping.
  /** Times the scene's search phrases (and then its narration) were rewritten because nothing was found. */
  rewrites: z.number().int().optional(),
  /** A generated clip was asked for (counts against the daily paid-clip limit). */
  generated: z.boolean().optional(),
  /** Clips the quality check rejected for this scene; never picked for it again. */
  rejected: z.array(z.string()).optional(),
  /** The sound step ran (with or without a match), so it doesn't run again. */
  soundChecked: z.boolean().optional(),
  /** The clip (URL) the pre-render check approved for this scene. */
  prechecked: z.string().optional(),
  /** The quality check split this scene's line over two clips; it is not split again. */
  split: z.boolean().optional(),
});

export type ScenePlan = z.infer<typeof ScenePlanSchema>;

export function readPlan(value: unknown): ScenePlan {
  const parsed = ScenePlanSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : {};
}

/** The plan with `patch` applied, as JSON for Prisma. */
export function mergePlan(value: unknown, patch: Partial<ScenePlan>): ScenePlan {
  return { ...readPlan(value), ...patch };
}

const clean = (q: string) => q.replace(/[^\p{L}\p{N} '-]+/gu, " ").replace(/\s+/g, " ").trim();

/**
 * Search phrases for a scene, best first: the plan's (written to describe what is visible), the
 * script's stockQuery, then words from the image prompt and the narration as a last resort.
 */
export function sceneQueries(
  scene: { plan?: unknown; stockQuery: string | null; narrationText: string; visualPrompt: string | null },
  topic: string,
  typed?: string,
): string[] {
  if (typed?.trim()) return [clean(typed)];
  const plan = readPlan(scene.plan);
  const words = (text: string, n: number) => clean(text).split(" ").filter(Boolean).slice(0, n).join(" ");
  const list = [
    ...(plan.searchQueries ?? []).map(clean),
    clean(scene.stockQuery ?? ""),
    scene.visualPrompt ? words(scene.visualPrompt, 5) : "",
    words(scene.narrationText, 4),
    words(topic, 3),
  ];
  const seen = new Set<string>();
  return list.filter((q) => {
    const key = q.toLowerCase();
    if (!q || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
