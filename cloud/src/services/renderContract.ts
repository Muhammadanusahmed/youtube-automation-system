import { z } from "zod";

/**
 * Wire contract between the Next.js app and the GitHub Actions render worker.
 * Imported by both sides, so it must stay free of server-only code (Prisma, secrets).
 *
 *   runner ── started ──▶ app   returns the RenderJob (scenes + a signed upload URL)
 *   runner ── rendered ─▶ app   mp4 uploaded; returns YouTube publish instructions if auto-publish
 *   runner ── published ▶ app   YouTube video id + the visibility YouTube reports
 *   runner ── failed ───▶ app   any stage failed (also sent by the workflow if the job dies)
 */

export const RENDER_WEBHOOK_PATH = "/api/render/webhook";

const base = {
  projectId: z.string().regex(/^[a-z0-9]{20,40}$/, "invalid project id"),
  runId: z.string().regex(/^\d{1,20}$/, "invalid run id"),
};

export const RenderEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("started"), ...base, runAttempt: z.number().int().min(1).max(100) }),
  z.object({
    event: z.literal("rendered"),
    ...base,
    sizeBytes: z.number().int().positive(),
    durationSeconds: z.number().positive(),
    /** The worker also rendered and uploaded the thumbnail. */
    thumbnail: z.boolean().optional(),
  }),
  z.object({
    event: z.literal("published"),
    ...base,
    youtubeVideoId: z.string().regex(/^[\w-]{6,20}$/),
    /** Visibility YouTube reports after the upload; absent when it couldn't be read back. */
    visibility: z
      .object({ privacyStatus: z.enum(["private", "unlisted", "public"]), publishAt: z.iso.datetime({ offset: true }).nullable() })
      .optional(),
  }),
  z.object({
    event: z.literal("failed"),
    ...base,
    stage: z.enum(["render", "publish"]),
    error: z.string().max(4000),
  }),
]);

export type RenderEvent = z.infer<typeof RenderEventSchema>;

export interface RenderJobScene {
  sceneIndex: number;
  audioUrl: string;
  imageUrl: string | null;
  videoClipUrl: string | null;
  durationSeconds: number;
  words: Array<{ word: string; startMs: number; endMs: number }>;
  /** Play the clip's own sound under the voice. */
  clipAudio?: boolean;
  clipStartSeconds?: number | null;
  sfxUrl?: string | null;
  edit?: "none" | "zoom_in" | "zoom_out" | "slow_motion" | "speed_up" | "shake" | null;
  onScreenText?: string | null;
  emphasis?: string[];
}

export interface RenderJob {
  projectId: string;
  format: "SHORT" | "LONG_FORM";
  captions: boolean;
  scenes: RenderJobScene[];
  /** The channel's branded frame, intro and outro; absent for channels without one. */
  brand?: { name: string; color: string; avatarUrl: string | null; cta: string } | null;
  upload: { url: string; method: "PUT"; headers: Record<string, string> };
  /** Background music, ducked under the voice. */
  musicUrl?: string | null;
  /** Render a thumbnail from this scene's middle frame with this text, and upload it here (JPEG). */
  thumbnail?: { sceneIndex: number; text: string; upload: { url: string; method: "PUT"; headers: Record<string, string> } } | null;
  /** Storage object limit; the worker sizes the bitrate to fit under it. */
  maxBytes: number;
}

export interface YouTubeVideoMetadata {
  snippet: {
    title: string;
    description: string;
    tags: string[];
    categoryId: string;
    defaultLanguage?: string;
    defaultAudioLanguage?: string;
  };
  status: {
    privacyStatus: "private" | "unlisted" | "public";
    publishAt?: string;
    selfDeclaredMadeForKids: boolean;
    containsSyntheticMedia: boolean;
  };
}

export interface PublishInstructions {
  /** Short-lived OAuth access token (about 1 hour); never the refresh token. */
  accessToken: string;
  metadata: YouTubeVideoMetadata;
}

export type StartedResponse = { job: RenderJob };
export type RenderedResponse = { videoUrl: string; publish: PublishInstructions | null };
export type AckResponse = { ok: true; ignored?: boolean };
