import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { optionalEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { uploadObject } from "@/lib/storage";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";
import { mergePlan, readPlan } from "./scenePlan";

/**
 * Sound for each scene, then music for the video:
 *
 *   1. The clip's own sound comes first. Gemini watches the clip (or looks at its frame) and says
 *      whether it has clear, fitting natural sound, and what visible thing makes a sound.
 *   2. Without useful sound, a sound effect of exactly that thing is searched on Freesound
 *      (FREESOUND_API_KEY; CC0 or CC BY only). Gemini listens to each candidate next to the
 *      clip's frame and only a match is used: no effect is better than a wrong one.
 *   3. A music bed for the mood the script chose: Coverr music (COVERR_API_KEY), else Freesound.
 */

const asJson = (value: unknown) => value as Prisma.InputJsonValue;
const INLINE_VIDEO_LIMIT = 15 * 1024 * 1024;

interface FreesoundHit {
  id: number;
  name: string;
  username: string;
  license: string;
  duration: number;
  url: string;
  previews?: Record<string, string>;
}

export interface SoundCandidate {
  url: string;
  title: string;
  credit: string;
  durationSeconds: number;
}

/** Freesound license URLs we may use on a monetized channel. */
export function freesoundLicenseOk(license: string): boolean {
  return /publicdomain\/zero|licenses\/by\/\d/.test(license) && !/-nc|by-nc|sampling/.test(license);
}

function freesoundCredit(hit: FreesoundHit): string {
  const zero = /publicdomain\/zero/.test(hit.license);
  return `Sound "${hit.name}" by ${hit.username} on Freesound${zero ? " (CC0)" : " (CC BY)"} ${hit.url}`;
}

export async function searchFreesound(query: string, options: { minSeconds: number; maxSeconds: number; music?: boolean }): Promise<SoundCandidate[]> {
  const token = optionalEnv("FREESOUND_API_KEY");
  if (!token) return [];
  const filter = `duration:[${options.minSeconds} TO ${options.maxSeconds}] license:("Creative Commons 0" OR "Attribution")${options.music ? " tag:music" : ""}`;
  const params = new URLSearchParams({ query: query.slice(0, 100), token, fields: "id,name,username,license,duration,previews,url", filter, page_size: "15", sort: "score" });
  let res: Response;
  try {
    res = await fetch(`https://freesound.org/apiv2/search/text/?${params}`, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new PipelineError("PROVIDER", `Freesound request failed: ${errorMessage(error)}`, { cause: error });
  }
  if (!res.ok) throw new PipelineError("PROVIDER", `Freesound returned ${res.status}${res.status === 401 ? " (check FREESOUND_API_KEY)" : ""}`);
  const data = (await res.json()) as { results?: FreesoundHit[] };
  return (data.results ?? []).flatMap((hit) => {
    const url = hit.previews?.["preview-hq-mp3"] ?? hit.previews?.["preview-lq-mp3"];
    if (!url || !freesoundLicenseOk(hit.license)) return [];
    return [{ url, title: hit.name, credit: freesoundCredit(hit), durationSeconds: hit.duration }];
  });
}

interface CoverrAudio {
  id: string;
  title?: string;
  name?: string;
  duration?: number;
  isPremium?: boolean;
  urls?: { preview?: string; previewDownload?: string; masterDownload?: string };
}

export async function searchCoverrMusic(query: string): Promise<SoundCandidate[]> {
  const key = optionalEnv("COVERR_API_KEY");
  if (!key) return [];
  const params = new URLSearchParams({ query: query.slice(0, 100), page_size: "20", filter: "is_premium:false" });
  let res: Response;
  try {
    res = await fetch(`https://api.coverr.co/audios?${params}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new PipelineError("PROVIDER", `Coverr request failed: ${errorMessage(error)}`, { cause: error });
  }
  if (!res.ok) throw new PipelineError("PROVIDER", `Coverr returned ${res.status}`);
  const data = (await res.json()) as { hits?: CoverrAudio[] };
  return (data.hits ?? []).flatMap((a) => {
    const url = a.urls?.previewDownload || a.urls?.preview;
    if (!url || a.isPremium) return [];
    return [{ url, title: a.title ?? a.name ?? "Coverr track", credit: `Music "${a.title ?? a.name ?? a.id}" from Coverr (https://coverr.co)`, durationSeconds: a.duration ?? 0 }];
  });
}

async function download(url: string, maxBytes: number): Promise<{ bytes: Uint8Array; type: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) return null;
    return { bytes, type: (res.headers.get("content-type") ?? "").split(";")[0] };
  } catch {
    return null;
  }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const ClipSoundSchema = z.object({
  usefulOwnSound: z.boolean().describe("The clip has clear natural sound that fits what is shown (not silence, music, talking or wind noise)."),
  soundSource: z.string().describe("The main visible thing that makes a sound, 1-4 English words (\"police car siren\", \"sports car engine\"), or empty."),
});

const MatchSchema = z.object({
  match: z.boolean().describe("The sound is clearly what the visible thing would make."),
  confidence: z.number().min(0).max(100),
});

/** Gemini's read of a clip's sound: watched when small enough, else judged from its frame. */
export async function inspectClipSound(
  input: { clipUrl: string; frameUrl: string | null; narration: string; hint: string | undefined; hasTrack: boolean | null },
  options: { client?: GeminiClient } = {},
): Promise<z.infer<typeof ClipSoundSchema>> {
  const video = input.hasTrack === false ? null : await download(input.clipUrl, INLINE_VIDEO_LIMIT);
  const frame = !video && input.frameUrl ? await download(input.frameUrl, 4_000_000) : null;
  const parts: unknown[] = video
    ? [{ inlineData: { data: b64(video.bytes), mimeType: video.type.startsWith("video/") ? video.type : "video/mp4" } }]
    : frame
      ? [{ inlineData: { data: b64(frame.bytes), mimeType: frame.type.startsWith("image/") ? frame.type : "image/jpeg" } }]
      : [];
  if (!parts.length) return { usefulOwnSound: false, soundSource: input.hint ?? "" };
  const { value } = await generateGeminiJson({
    task: "Clip sound check",
    systemInstruction: "You are a sound designer for short documentary videos.",
    prompt: [
      video ? "Above is a video clip (with its own sound track, if any)." : "Above is a frame from a video clip that has no usable sound.",
      `The narrator says over it: "${input.narration}"`,
      input.hint ? `The script suggests this sound: ${input.hint}` : "",
      video ? "Does the clip's own sound clearly fit what is shown?" : "Answer usefulOwnSound false.",
      "Name the main visible thing that makes a sound, exactly as it looks (a car is not a truck; a siren only if it is a police or emergency vehicle). Empty if nothing visible makes a sound.",
    ]
      .filter(Boolean)
      .join("\n"),
    parts,
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(ClipSoundSchema)),
    parse: (text) => ClipSoundSchema.parse(parseJsonText(text)),
    ...options,
  });
  return video ? value : { ...value, usefulOwnSound: false };
}

/** Gemini listens to a sound effect next to the clip's frame: does it match what is shown? */
export async function soundMatches(
  input: { audio: Uint8Array; audioType: string; frame: { bytes: Uint8Array; type: string } | null; source: string },
  options: { client?: GeminiClient } = {},
): Promise<boolean> {
  const parts: unknown[] = [{ inlineData: { data: b64(input.audio), mimeType: input.audioType.startsWith("audio/") ? input.audioType : "audio/mpeg" } }];
  if (input.frame) parts.push({ inlineData: { data: b64(input.frame.bytes), mimeType: input.frame.type.startsWith("image/") ? input.frame.type : "image/jpeg" } });
  const { value } = await generateGeminiJson({
    task: "Sound match",
    systemInstruction: "You are a strict sound designer. A wrong sound effect is worse than none.",
    prompt: `The first part is a sound effect${input.frame ? ", the second a frame of the clip it would play under" : ""}. It should be the sound of: ${input.source}. Is it clearly that sound (no music, no voices, no unrelated noise), and does it fit the picture?`,
    parts,
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(MatchSchema)),
    parse: (text) => MatchSchema.parse(parseJsonText(text)),
    ...options,
  });
  return value.match && value.confidence >= 60;
}

export interface SoundStepResult {
  sceneIndex: number;
  ownSound: boolean;
  effect: string | null;
}

/** The sound step for one scene; marks it checked whatever it finds. */
export async function soundForScene(sceneId: string, options: { client?: GeminiClient } = {}): Promise<SoundStepResult> {
  const scene = await prisma.scene.findUnique({
    where: { id: sceneId },
    include: { project: { select: { id: true, channel: { select: { soundEffects: true } } } } },
  });
  if (!scene?.videoClipUrl) throw new PipelineError("NOT_FOUND", `Scene ${sceneId} has no clip.`);
  const plan = readPlan(scene.plan);
  const done = (data: Prisma.SceneUpdateInput, result: Omit<SoundStepResult, "sceneIndex">) =>
    prisma.scene
      .update({ where: { id: sceneId }, data: { ...data, plan: asJson(mergePlan(scene.plan, { soundChecked: true })) } })
      .then(() => ({ sceneIndex: scene.sceneIndex, ...result }));

  const look = await inspectClipSound(
    { clipUrl: scene.videoClipUrl, frameUrl: scene.imageUrl, narration: scene.narrationText, hint: plan.sound, hasTrack: scene.clipHasAudio ?? null },
    options,
  );
  if (look.usefulOwnSound) return done({ clipHasAudio: true, sfxUrl: null, sfxLabel: null, sfxCredit: null }, { ownSound: true, effect: null });
  // The clip's own track (if any) is noise or silence: keep it muted.
  const muted: Prisma.SceneUpdateInput = { clipHasAudio: false };
  const source = look.soundSource.trim() || plan.sound?.trim() || "";
  if (!scene.project.channel.soundEffects || !source || !optionalEnv("FREESOUND_API_KEY")) return done(muted, { ownSound: false, effect: null });

  const frame = scene.imageUrl ? await download(scene.imageUrl, 4_000_000) : null;
  const queries = [...new Set([source, plan.sound?.trim(), source.split(" ").slice(-2).join(" ")].filter((q): q is string => Boolean(q)))];
  const tried = new Set<string>();
  for (const query of queries.slice(0, 3)) {
    const found = await searchFreesound(query, { minSeconds: 1, maxSeconds: 30 }).catch(() => []);
    for (const candidate of found.filter((c) => !tried.has(c.url)).slice(0, 3)) {
      tried.add(candidate.url);
      const audio = await download(candidate.url, 5_000_000);
      if (!audio) continue;
      const ok = await soundMatches({ audio: audio.bytes, audioType: audio.type, frame, source }, options).catch(() => false);
      if (!ok) continue;
      const path = `projects/${scene.project.id}/scenes/${scene.id}/sfx-${Date.now()}.mp3`;
      const sfxUrl = await uploadObject(path, audio.bytes, "audio/mpeg");
      return done({ ...muted, sfxUrl, sfxLabel: source.slice(0, 80), sfxCredit: candidate.credit }, { ownSound: false, effect: source });
    }
    if (tried.size >= 6) break;
  }
  return done({ ...muted, sfxUrl: null, sfxLabel: null, sfxCredit: null }, { ownSound: false, effect: null });
}

const MoodSchema = z.object({ musicMood: z.string().optional() });

/** Pick the video's music bed. Sets musicUrl ("" when nothing fit, so it isn't searched again). */
export async function musicForProject(projectId: string, random: () => number = Math.random): Promise<string | null> {
  const project = await prisma.videoProject.findUnique({ where: { id: projectId }, select: { id: true, script: true, topic: true } });
  if (!project) throw new PipelineError("NOT_FOUND", `Project ${projectId} not found.`);
  const parsed = MoodSchema.safeParse(project.script ?? {});
  const mood = (parsed.success && parsed.data.musicMood?.trim()) || "cinematic ambient background";
  let candidates: SoundCandidate[] = [];
  for (const search of [() => searchCoverrMusic(mood), () => searchFreesound(`${mood} music`, { minSeconds: 45, maxSeconds: 600, music: true })]) {
    candidates = await search().catch(() => []);
    if (candidates.length) break;
  }
  const pick = candidates.length ? candidates[Math.floor(random() * Math.min(5, candidates.length))] : null;
  await prisma.videoProject.update({ where: { id: projectId }, data: { musicUrl: pick?.url ?? "", musicCredit: pick?.credit ?? null } });
  return pick?.url ?? null;
}

export const SoundSettingsSchema = z.object({
  multiVoice: z.boolean(),
  secondVoice: z.string().trim().max(120).nullable(),
  soundEffects: z.boolean(),
  backgroundMusic: z.boolean(),
});

/** Per channel: a second narrator (optional), sound effects and the music bed. */
export async function saveSoundSettings(channelId: string, input: z.input<typeof SoundSettingsSchema>) {
  const data = SoundSettingsSchema.parse(input);
  const { isValidVoice } = await import("@/lib/voices");
  if (data.multiVoice && !data.secondVoice) throw new PipelineError("CONFLICT", "Pick the second voice, or turn two voices off.");
  if (data.secondVoice && !isValidVoice(data.secondVoice)) throw new PipelineError("CONFLICT", `"${data.secondVoice}" is not a voice the studio knows (e.g. en-US-GuyNeural, gemini:Charon).`);
  return prisma.channel.update({ where: { id: channelId }, data: { ...data, secondVoice: data.secondVoice || null } });
}
