import { z } from "zod";
import type { VideoFormat } from "@/generated/prisma/enums";
import { PipelineError } from "@/lib/errors";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";
import { EDIT_MOVES, SPEAKERS, VISUAL_MODES, type ScenePlan } from "./scenePlan";

export type { GeminiClient } from "./gemini";

// ─────────────────────────────────────────────────────────────
// Output contract
// ─────────────────────────────────────────────────────────────

const beatShape = {
  narration: z
    .string()
    .min(1)
    .describe("Exact words the narrator speaks over this shot. Plain spoken text: no stage directions, markdown or emojis."),
  imagePrompt: z
    .string()
    .min(1)
    .describe(
      "Text-to-image prompt for one cinematic frame: subject, setting, composition, lighting, mood. Never request text, captions, logos or a real person's likeness.",
    ),
  stockQuery: z.string().min(1).describe("2-4 plain English words that would find matching stock B-roll footage."),
};

/** The shot plan of a beat. Required when Gemini writes a script; optional when an older script is read back. */
const planShape = {
  visualMode: z
    .enum(VISUAL_MODES)
    .describe(
      "How this shot's video clip is made. \"find\": real footage of it surely exists in stock or public archive libraries " +
        "(people, places, cities, vehicles, animals, nature, objects, everyday actions, well-known historical events). " +
        "\"generate\": only when no real footage can exist (a specific imagined or reconstructed moment, an abstract idea); " +
        "an AI video model then makes it. Prefer \"find\".",
    ),
  searchQueries: z
    .array(z.string().min(1))
    .min(1)
    .max(3)
    .describe(
      "1-3 English stock-footage searches for this shot, best first, 2-5 words each, naming what is VISIBLE on screen " +
        "(\"police car night street\", \"crowd protest city\"), never abstract words. Each a different angle.",
    ),
  sound: z
    .string()
    .describe(
      "The real sound the visible subject makes, for a quiet sound effect under the voice (\"police siren\", \"car engine passing\", " +
        "\"ocean waves\", \"crowd chatter\"). It must belong to the main thing on screen. Empty string when nothing on screen makes a sound.",
    ),
  speaker: z
    .enum(SPEAKERS)
    .describe("\"main\" narrator for almost everything. \"second\" only for a quoted line or a second character's voice."),
  edit: z
    .enum(EDIT_MOVES)
    .describe(
      "The camera move that fits the moment: zoom_in (tension, reveal), zoom_out (scale, aftermath), slow_motion (emotion, impact), " +
        "speed_up (time passing, action), shake (shock, danger), none (calm). Vary them across the video.",
    ),
  onScreenText: z
    .string()
    .describe("At most 5 words that pop up on screen (a date, a name, a number, a key phrase), or an empty string. Use it on a few beats only."),
  emphasis: z.array(z.string()).max(3).describe("Up to 3 single words from this beat's narration that the captions highlight."),
};

const beatPlanShape = { ...beatShape, ...planShape };
const lenientPlan = Object.fromEntries(Object.entries(planShape).map(([k, v]) => [k, v.optional()])) as {
  [K in keyof typeof planShape]: z.ZodOptional<(typeof planShape)[K]>;
};
const lenientBeat = { ...beatShape, ...lenientPlan };

function scriptSchema<B extends z.ZodRawShape>(beat: B, strict: boolean) {
  const extras = {
    musicMood: z.string().describe("2-4 English words for the background music's mood and genre (\"dark suspense ambient\", \"uplifting acoustic\")."),
    thumbnailText: z.string().describe("2-4 punchy words for the thumbnail, different from the title."),
    thumbnailScene: z.number().int().min(0).describe("Index of the beat (0 = hook) with the most striking picture, for the thumbnail."),
  };
  return z.object({
    title: z.string().min(1).describe("Curiosity-driven YouTube title, under 70 characters."),
    description: z.string().min(1).describe("YouTube description: 2-3 short paragraphs, then 3-5 relevant hashtags."),
    // No maxItems: extra tags are trimmed to YouTube's 500-character budget instead of failing the script.
    tags: z.array(z.string().min(1)).describe("10-20 SEO tags, most specific first."),
    hook: z.object(beat).describe("Opening beat that earns the viewer's attention within 3 seconds: the most dramatic, fastest-moving shot of the video."),
    sections: z
      .array(z.object({ heading: z.string().min(1).describe("Short chapter title for this beat."), ...beat }))
      .min(1)
      .max(40),
    cta: z.object(beat).describe("Closing beat with a natural call to action (subscribe, comment, watch next)."),
    ...(strict ? extras : { musicMood: extras.musicMood.optional(), thumbnailText: extras.thumbnailText.optional(), thumbnailScene: extras.thumbnailScene.optional() }),
  });
}

/** Reads any stored script, with or without shot plans. */
export const ScriptSchema = scriptSchema(lenientBeat, false);
/** What Gemini must write: every beat with its shot plan. */
const GenerationSchema = scriptSchema(beatPlanShape, true);

export type VideoScript = z.infer<typeof ScriptSchema>;

export type SceneKind = "hook" | "section" | "cta";

/** One narrated beat, flattened in play order: hook, sections..., cta. */
export interface PlannedScene {
  sceneIndex: number;
  kind: SceneKind;
  heading: string | null;
  narration: string;
  imagePrompt: string;
  stockQuery: string;
  plan: ScenePlan;
  estimatedSeconds: number;
  startSeconds: number;
  endSeconds: number;
}

/** Stored in VideoProject.script. */
export type StoredScript = VideoScript & {
  version: 1;
  model: string;
  generatedAt: string;
  timestamps: Array<Pick<PlannedScene, "sceneIndex" | "kind" | "heading" | "startSeconds" | "endSeconds">>;
};

export interface ScriptRequest {
  topic: string;
  niche: string;
  format: VideoFormat;
  language?: string;
  targetAudience?: string | null;
  /** Channel.defaultScriptPrompt: house style, persona, recurring segments... */
  channelPrompt?: string | null;
  /** Gemini's lessons from the channel's YouTube stats (see analytics.ts). */
  performanceNotes?: string | null;
  /** Growth goal brief and the Growth Lab mastermind's strategy (see growthGoal.ts). */
  growth?: string | null;
  /** Cap on body sections (scenes = hook + sections + CTA). Flow-only channels use it to save credits. */
  maxSections?: number;
  /** Today's date, so the script talks about what is current (a game that is already out). */
  today?: string;
  /** The channel's latest titles: the new title must not reuse their wording or structure. */
  recentTitles?: string[];
  /** What the channel's picture is (see gameFootage.ts): the beats must describe things that picture can show. */
  world?: "game" | "real" | "generated";
}

export interface GeneratedScript {
  model: string;
  script: VideoScript;
  scenes: PlannedScene[];
  stored: StoredScript;
}

// ─────────────────────────────────────────────────────────────
// Timing helpers
// ─────────────────────────────────────────────────────────────

/** Typical neural-voice pace (~150 wpm). Real durations are measured after TTS. */
const WORDS_PER_SECOND = 2.5;

export function estimateSpeechSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1.5, Math.round((words / WORDS_PER_SECOND) * 10) / 10);
}

export function planScenes(script: VideoScript): PlannedScene[] {
  const beats: Array<{ kind: SceneKind; heading: string | null } & z.infer<z.ZodObject<typeof lenientBeat>>> = [
    { kind: "hook", heading: null, ...script.hook },
    ...script.sections.map((s) => ({ kind: "section" as const, ...s })),
    { kind: "cta", heading: null, ...script.cta },
  ];

  let cursor = 0;
  return beats.map((beat, sceneIndex) => {
    const estimatedSeconds = estimateSpeechSeconds(beat.narration);
    const startSeconds = Math.round(cursor * 10) / 10;
    cursor += estimatedSeconds;
    return {
      sceneIndex,
      kind: beat.kind,
      heading: beat.heading,
      narration: beat.narration.trim(),
      imagePrompt: beat.imagePrompt.trim(),
      stockQuery: beat.stockQuery.trim(),
      plan: {
        ...(beat.visualMode ? { visualMode: beat.visualMode } : {}),
        ...(beat.searchQueries?.length ? { searchQueries: beat.searchQueries.map((q) => q.trim()).filter(Boolean).slice(0, 3) } : {}),
        ...(beat.sound?.trim() ? { sound: beat.sound.trim() } : {}),
        ...(beat.speaker ? { speaker: beat.speaker } : {}),
        ...(beat.edit ? { edit: beat.edit } : {}),
        ...(beat.onScreenText?.trim() ? { onScreenText: beat.onScreenText.trim().split(/\s+/).slice(0, 5).join(" ") } : {}),
        ...(beat.emphasis?.length ? { emphasis: beat.emphasis.map((w) => w.trim()).filter(Boolean).slice(0, 3) } : {}),
      },
      estimatedSeconds,
      startSeconds,
      endSeconds: Math.round(cursor * 10) / 10,
    };
  });
}

function formatTimestamp(totalSeconds: number): string {
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * YouTube chapter lines ("0:00 Intro") from the script headings and the real scene durations.
 * YouTube only shows chapters when there are at least 3, the first is 0:00, and each lasts 10s+;
 * shorter chapters are merged into the previous one. Returns [] when those rules can't be met.
 */
export function buildChapters(script: VideoScript, sceneDurations: number[]): string[] {
  const chapters: Array<{ title: string; start: number }> = [];
  let cursor = 0;
  const titles = ["Intro", ...script.sections.map((s) => s.heading)];
  titles.forEach((title, i) => {
    const last = chapters.at(-1);
    // Beats sharing a heading form one chapter; a chapter under 10s absorbs the next beat.
    if (!last || (title !== last.title && cursor - last.start >= 10)) {
      chapters.push({ title, start: cursor });
    }
    cursor += sceneDurations[i] ?? 0;
  });
  cursor += sceneDurations[titles.length] ?? 0; // CTA belongs to the final chapter
  const last = chapters.at(-1);
  if (last && chapters.length > 1 && cursor - last.start < 10) chapters.pop();
  return chapters.length >= 3 ? chapters.map((c) => `${formatTimestamp(c.start)} ${c.title}`) : [];
}

// ─────────────────────────────────────────────────────────────
// Prompting
// ─────────────────────────────────────────────────────────────

const FORMAT_BRIEF: Record<VideoFormat, string> = {
  SHORT:
    "Format: YouTube Short (vertical 9:16). Total narration 45-55 seconds (about 120-140 words). " +
    "Use 4-6 sections of one or two punchy sentences each. The hook must work with the sound off as a visual too.",
  LONG_FORM:
    "Format: long-form YouTube video (16:9). Total narration 6-8 minutes (about 900-1200 words). " +
    "Use 12-24 sections of 2-4 sentences each, grouped into a clear narrative arc with open loops that pay off later.",
};

export function buildSystemInstruction(req: ScriptRequest): string {
  return [
    ...(req.maxSections ? [`Write exactly ${req.maxSections} sections (this overrides the section count below); keep the full story in them.`] : []),
    `You are an expert scriptwriter for a faceless YouTube channel in the "${req.niche}" niche.`,
    "Write for a neural text-to-speech voiceover: short, conversational sentences; no stage directions, speaker labels, markdown, emojis or URLs.",
    "Each beat is one continuous shot: its narration is spoken over a single visual.",
    "Only state facts you are confident are accurate. Avoid precise statistics, dates or quotes unless they are well established.",
    "stockQuery is always in English, even when the narration is not.",
    "Every beat must be shown with real moving video, never a still picture. Write each beat so a matching video clip can be found " +
      "(concrete, filmable subjects) and plan the shot: visualMode, searchQueries, sound, edit, onScreenText and emphasis.",
    req.channelPrompt?.trim() ? `Channel style guide from the operator:\n${req.channelPrompt.trim()}` : "",
    req.performanceNotes?.trim() ? `Lessons from this channel's YouTube performance (apply them):\n${req.performanceNotes.trim()}` : "",
    req.growth?.trim() ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildUserPrompt(req: ScriptRequest): string {
  return [
    `Topic: ${req.topic.trim()}`,
    FORMAT_BRIEF[req.format],
    `Narration language: ${req.language ?? "en"}.`,
    req.targetAudience?.trim() ? `Target audience: ${req.targetAudience.trim()}.` : "",
    req.today ? `Today is ${req.today}. Talk about things as they are today (if the game is already out, it is out: no pre-release speculation).` : "",
    req.world === "game"
      ? "The picture is real gameplay footage of the game. Every beat must describe something a player can SEE in the game (a place, a vehicle, a character, an action, a menu), never real-world scenes, and its stockQuery/searchQueries must name that in-game thing."
      : req.world === "generated"
        ? "What works on this channel is AI-made or animated visuals: prefer visualMode \"generate\" with a vivid prompt for shots no real camera could film."
        : req.world === "real"
          ? "The picture is real-world camera footage: every beat must describe something a camera can film, and its search phrases must name it plainly."
          : "",
    req.recentTitles?.length
      ? `Our latest titles (the new title must use a different wording and structure, not the same formula with a new word):\n${req.recentTitles.slice(0, 15).map((t) => `- ${t}`).join("\n")}`
      : "",
    "Return only the JSON object described by the response schema.",
  ]
    .filter(Boolean)
    .join("\n");
}

export const GEMINI_RESPONSE_SCHEMA = sanitizeSchema(z.toJSONSchema(GenerationSchema));

// ─────────────────────────────────────────────────────────────
// Parsing
// ─────────────────────────────────────────────────────────────

export function parseScriptResponse(text: string | undefined): VideoScript {
  const parsed = ScriptSchema.safeParse(parseJsonText(text));
  if (!parsed.success) {
    throw new Error(`Gemini JSON did not match the script schema: ${z.prettifyError(parsed.error)}`);
  }
  return normalizeMetadata(parsed.data);
}

/** Enforce YouTube limits: title <= 100 chars, description <= 5000, tags <= 500 chars total. */
function normalizeMetadata(script: VideoScript): VideoScript {
  const tags: string[] = [];
  let tagChars = 0;
  for (const raw of script.tags) {
    const tag = raw.replace(/^#/, "").replace(/[<>]/g, "").trim();
    if (!tag || tags.includes(tag)) continue;
    // YouTube counts quotes around multi-word tags plus a comma separator.
    const cost = tag.length + (tag.includes(" ") ? 2 : 0) + (tags.length ? 1 : 0);
    if (tagChars + cost > 500) break;
    tags.push(tag);
    tagChars += cost;
  }
  return {
    ...script,
    title: script.title.replace(/[<>]/g, "").trim().slice(0, 100),
    description: script.description.replace(/[<>]/g, "").trim().slice(0, 5000),
    tags,
  };
}

// ─────────────────────────────────────────────────────────────
// Generation
// ─────────────────────────────────────────────────────────────

/** Generate a structured script with Gemini on the free tier (see gemini.ts for retries/fallback). */
export async function generateScript(
  req: ScriptRequest,
  options: { client?: GeminiClient; models?: string[]; retryDelayMs?: number } = {},
): Promise<GeneratedScript> {
  if (!req.topic.trim()) throw new PipelineError("CONFLICT", "The project has no topic to write about.");

  const { model, value: script } = await generateGeminiJson({
    task: "Script generation",
    systemInstruction: buildSystemInstruction(req),
    prompt: buildUserPrompt(req),
    responseJsonSchema: GEMINI_RESPONSE_SCHEMA,
    parse: parseScriptResponse,
    ...options,
  });
  // Enforce the cap even if the model wrote more: every scene is a paid Flow clip on Flow-only channels.
  if (req.maxSections && script.sections.length > req.maxSections) script.sections = script.sections.slice(0, req.maxSections);
  const scenes = planScenes(script);
  return {
    model,
    script,
    scenes,
    stored: {
      version: 1,
      model,
      generatedAt: new Date().toISOString(),
      ...script,
      timestamps: scenes.map(({ sceneIndex, kind, heading, startSeconds, endSeconds }) => ({
        sceneIndex,
        kind,
        heading,
        startSeconds,
        endSeconds,
      })),
    },
  };
}
