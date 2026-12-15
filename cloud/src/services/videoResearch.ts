import { GoogleGenAI, MediaResolution } from "@google/genai";
import { requireEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { type GeminiClient, geminiModels, parseJsonText } from "./gemini";
import { getChannelAccessToken } from "./youtube";

// Research any public YouTube video or playlist: metadata through the YouTube Data API (using a
// connected channel's grant) and transcripts from YouTube's own caption tracks, cached in Postgres.

export type ParsedYouTubeUrl = { kind: "video"; videoId: string } | { kind: "playlist"; playlistId: string };

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,64}$/;

/** Accepts watch, youtu.be, shorts, embed, live and playlist URLs, or a bare video id. */
export function parseYouTubeUrl(input: string): ParsedYouTubeUrl {
  const raw = input.trim();
  if (VIDEO_ID.test(raw)) return { kind: "video", videoId: raw };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new PipelineError("CONFLICT", "That is not a YouTube link.");
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0];
    if (VIDEO_ID.test(id)) return { kind: "video", videoId: id };
  }
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const v = url.searchParams.get("v");
    if (v && VIDEO_ID.test(v)) return { kind: "video", videoId: v };
    const list = url.searchParams.get("list");
    if (list && PLAYLIST_ID.test(list)) return { kind: "playlist", playlistId: list };
    const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return { kind: "video", videoId: m[1] };
  }
  throw new PipelineError("CONFLICT", "That is not a YouTube video or playlist link.");
}

export interface ResearchVideo {
  id: string;
  title: string;
  channel: string;
  /** The uploader's YouTube channel id (UC...), when YouTube reports it. */
  channelId: string | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  thumbnail: string | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  tags: string[];
  description: string;
  /** "creativeCommon" (CC BY: anyone may reuse with credit) or "youtube" (standard license). */
  license?: string | null;
}

export interface ResearchPlaylist {
  id: string;
  title: string;
  channel: string;
  videos: ResearchVideo[];
}

/** "PT1H2M3S" → 3723. */
export function parseIsoDuration(value: string | undefined): number | null {
  const m = value?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const [, d, h, min, s] = m.map((x) => Number(x ?? 0));
  return d * 86_400 + h * 3600 + min * 60 + s;
}

/** A token from any channel connected to YouTube; research only needs read access. */
async function researchToken(): Promise<string> {
  const channel = await prisma.channel.findFirst({
    where: { oauthRefreshTokenEnc: { not: null } },
    select: { id: true, name: true, oauthRefreshTokenEnc: true },
    orderBy: { createdAt: "asc" },
  });
  if (!channel) throw new PipelineError("CONFLICT", "Connect at least one channel to YouTube to look up video details.");
  return getChannelAccessToken(channel);
}

async function ytGet<T>(path: string, params: Record<string, string>, token: string): Promise<T> {
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new PipelineError("PROVIDER", `YouTube ${path} failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return (await res.json()) as T;
}

interface ApiVideo {
  id: string;
  snippet?: { title?: string; channelTitle?: string; channelId?: string; publishedAt?: string; description?: string; tags?: string[]; thumbnails?: Record<string, { url?: string }> };
  contentDetails?: { duration?: string };
  statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
  status?: { license?: string };
}

const num = (v: string | undefined) => (v == null ? null : Number(v));

function toResearchVideo(v: ApiVideo): ResearchVideo {
  const t = v.snippet?.thumbnails ?? {};
  return {
    id: v.id,
    title: v.snippet?.title ?? "Untitled",
    channel: v.snippet?.channelTitle ?? "",
    channelId: v.snippet?.channelId ?? null,
    publishedAt: v.snippet?.publishedAt ?? null,
    durationSeconds: parseIsoDuration(v.contentDetails?.duration),
    thumbnail: (t.maxres ?? t.high ?? t.medium ?? t.default)?.url ?? null,
    views: num(v.statistics?.viewCount),
    likes: num(v.statistics?.likeCount),
    comments: num(v.statistics?.commentCount),
    tags: v.snippet?.tags ?? [],
    description: v.snippet?.description ?? "",
    license: v.status?.license ?? null,
  };
}

async function fetchVideos(ids: string[], token: string): Promise<ResearchVideo[]> {
  const out: ResearchVideo[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const page = await ytGet<{ items?: ApiVideo[] }>(
      "videos",
      { part: "snippet,contentDetails,statistics,status", id: ids.slice(i, i + 50).join(","), maxResults: "50" },
      token,
    );
    out.push(...(page.items ?? []).map(toResearchVideo));
  }
  return out;
}

export async function getResearchVideo(videoId: string): Promise<ResearchVideo> {
  const [video] = await fetchVideos([videoId], await researchToken());
  if (!video) throw new PipelineError("NOT_FOUND", "Video not found, or it is private.");
  return video;
}

export interface YouTubeChannelInfo {
  id: string;
  title: string;
  handle: string | null;
  url: string;
}

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

/**
 * A creator's channel from a channel link (/channel/UC..., /@handle), a bare @handle or UC id,
 * or any of their video links. 1-2 quota units.
 */
export async function resolveYouTubeChannel(input: string): Promise<YouTubeChannelInfo> {
  const raw = input.trim();
  const token = await researchToken();
  let params: Record<string, string> | null = null;
  if (CHANNEL_ID.test(raw)) params = { id: raw };
  else if (/^@[\w.-]{3,}$/.test(raw)) params = { forHandle: raw };
  else {
    let url: URL | null = null;
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      url = null;
    }
    const path = url?.pathname ?? "";
    const byId = path.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/);
    const byHandle = path.match(/^\/(@[\w.-]{3,})/);
    if (byId) params = { id: byId[1] };
    else if (byHandle) params = { forHandle: decodeURIComponent(byHandle[1]) };
    else {
      const parsed = parseYouTubeUrl(raw); // a video link: its uploader
      if (parsed.kind !== "video") throw new PipelineError("CONFLICT", "Paste the creator's channel link, @handle or one of their video links.");
      const [video] = await fetchVideos([parsed.videoId], token);
      if (!video?.channelId) throw new PipelineError("NOT_FOUND", "Couldn't find that video's channel.");
      params = { id: video.channelId };
    }
  }
  const body = await ytGet<{ items?: Array<{ id?: string; snippet?: { title?: string; customUrl?: string } }> }>("channels", { part: "snippet", ...params }, token);
  const item = body.items?.[0];
  if (!item?.id) throw new PipelineError("NOT_FOUND", "YouTube has no channel at that link.");
  const handle = item.snippet?.customUrl ?? null;
  return {
    id: item.id,
    title: item.snippet?.title ?? "Untitled channel",
    handle,
    url: handle ? `https://www.youtube.com/${handle.startsWith("@") ? handle : `@${handle}`}` : `https://www.youtube.com/channel/${item.id}`,
  };
}

/** A channel's newest uploads with durations and stats, newest first (2 quota units). */
export async function listChannelUploads(channelId: string, limit = 15): Promise<ResearchVideo[]> {
  if (!CHANNEL_ID.test(channelId)) throw new PipelineError("CONFLICT", `Not a channel id: ${channelId}`);
  const token = await researchToken();
  const page = await ytGet<{ items?: Array<{ contentDetails?: { videoId?: string } }> }>(
    "playlistItems",
    { part: "contentDetails", playlistId: `UU${channelId.slice(2)}`, maxResults: String(Math.min(50, limit)) },
    token,
  );
  const ids = (page.items ?? []).map((i) => i.contentDetails?.videoId).filter((id): id is string => Boolean(id));
  const videos = ids.length ? await fetchVideos(ids, token) : [];
  return videos.sort((a, b) => Date.parse(b.publishedAt ?? "0") - Date.parse(a.publishedAt ?? "0"));
}

export const CREATIVE_COMMONS = "creativeCommon";

/**
 * Videos on a topic that their uploaders licensed Creative Commons Attribution (CC BY): reuse is
 * allowed with credit. Most relevant first, each license re-checked on the video itself
 * (search 100 quota units + 1 for details).
 */
export async function searchCreativeCommons(query: string, options: { publishedAfter?: Date; limit?: number } = {}): Promise<ResearchVideo[]> {
  const token = await researchToken();
  const page = await ytGet<{ items?: Array<{ id?: { videoId?: string } }> }>(
    "search",
    {
      part: "id",
      type: "video",
      q: query.slice(0, 200),
      videoLicense: CREATIVE_COMMONS,
      relevanceLanguage: "en",
      safeSearch: "moderate",
      ...(options.publishedAfter ? { publishedAfter: options.publishedAfter.toISOString() } : {}),
      maxResults: String(Math.min(50, options.limit ?? 15)),
    },
    token,
  );
  const ids = (page.items ?? []).map((i) => i.id?.videoId).filter((id): id is string => Boolean(id));
  const videos = ids.length ? await fetchVideos(ids, token) : [];
  const order = new Map(ids.map((id, i) => [id, i]));
  return videos.filter((v) => v.license === CREATIVE_COMMONS).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

/** Playlist details and up to `limit` of its videos (1 quota unit per 50 videos). */
export async function getResearchPlaylist(playlistId: string, limit = 200): Promise<ResearchPlaylist> {
  const token = await researchToken();
  const meta = await ytGet<{ items?: Array<{ snippet?: { title?: string; channelTitle?: string } }> }>(
    "playlists",
    { part: "snippet", id: playlistId },
    token,
  );
  const info = meta.items?.[0];
  if (!info) throw new PipelineError("NOT_FOUND", "Playlist not found, or it is private.");

  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await ytGet<{ nextPageToken?: string; items?: Array<{ contentDetails?: { videoId?: string } }> }>(
      "playlistItems",
      { part: "contentDetails", playlistId, maxResults: "50", ...(pageToken ? { pageToken } : {}) },
      token,
    );
    for (const item of page.items ?? []) if (item.contentDetails?.videoId) ids.push(item.contentDetails.videoId);
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < limit);

  const videos = await fetchVideos(ids.slice(0, limit), token);
  return { id: playlistId, title: info.snippet?.title ?? "Untitled playlist", channel: info.snippet?.channelTitle ?? "", videos };
}

// ─────────────────────────────────────────────────────────────
// Transcripts
// ─────────────────────────────────────────────────────────────

export type TranscriptFailure = "DISABLED" | "NOT_FOUND" | "BLOCKED" | "UNAVAILABLE";

/** Why a transcript could not be fetched; BLOCKED is temporary and worth retrying later. */
export class TranscriptError extends PipelineError {
  readonly reason: TranscriptFailure;
  constructor(reason: TranscriptFailure, message: string) {
    super(reason === "BLOCKED" ? "PROVIDER" : "NOT_FOUND", message);
    this.reason = reason;
  }
}

export interface Transcript {
  videoId: string;
  language: string;
  translated: boolean;
  text: string;
  cached: boolean;
  /** "ai" when YouTube blocked caption access and Gemini transcribed the video instead. */
  source?: "captions" | "ai";
}

interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string; // "asr" for auto-generated
  isTranslatable?: boolean;
}

/**
 * YouTube player clients to ask for caption tracks. Datacenter IPs (Vercel) often get a
 * "confirm you're not a bot" answer from one client and a normal one from another, so each is
 * tried in turn before giving up.
 */
const PLAYER_CLIENTS = [
  {
    client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30, hl: "en" },
    userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
  },
  {
    client: { clientName: "IOS", clientVersion: "20.10.4", deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82", hl: "en" },
    userAgent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  },
  {
    client: { clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", clientVersion: "2.0", hl: "en" },
    thirdParty: { embedUrl: "https://www.youtube.com/" },
    userAgent: "Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  },
  {
    client: { clientName: "WEB_EMBEDDED_PLAYER", clientVersion: "1.20250310.01.00", hl: "en" },
    thirdParty: { embedUrl: "https://www.youtube.com/" },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
  },
];

type PlayerClient = (typeof PLAYER_CLIENTS)[number];

/**
 * Messages YouTube gives when it refuses this client or this server (an outdated client version,
 * or a bot check). They are not about the video itself, so they count as BLOCKED: the next client
 * is tried, and finally the Gemini fallback in getTranscript.
 */
const CLIENT_REFUSED = /no longer supported|not supported in this application|confirm you.?re not a bot|not a bot/i;

async function fetchCaptionTracksWith(videoId: string, player: PlayerClient): Promise<CaptionTrack[]> {
  let res: Response;
  try {
    res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": player.userAgent },
      body: JSON.stringify({
        context: { client: player.client, ...("thirdParty" in player ? { thirdParty: player.thirdParty } : {}) },
        videoId,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new TranscriptError("BLOCKED", `Could not reach YouTube: ${errorMessage(error)}`);
  }
  if (res.status === 429 || res.status === 403) throw new TranscriptError("BLOCKED", "YouTube is temporarily refusing transcript requests from this server. Try again in a few minutes.");
  if (!res.ok) throw new TranscriptError("UNAVAILABLE", `YouTube answered ${res.status}.`);
  const body = (await res.json()) as {
    playabilityStatus?: { status?: string; reason?: string };
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } };
  };
  const status = body.playabilityStatus?.status;
  const reason = body.playabilityStatus?.reason ?? "";
  if (CLIENT_REFUSED.test(reason)) {
    throw new TranscriptError("BLOCKED", `YouTube refused this transcript request (${reason.slice(0, 120)}).`);
  }
  if (status && status !== "OK") {
    // From a server IP, YouTube often answers "This video is unavailable" to one client for a video that
    // is public (the Data API still lists it). Treat every non-OK answer as a refusal of this client, so
    // the next client and then the Gemini fallback get a turn. Truly private videos fail there with a clear message.
    throw new TranscriptError("BLOCKED", reason || "Video unavailable or private.");
  }
  const tracks = body.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!tracks?.length) throw new TranscriptError("DISABLED", "This video has no captions.");
  return tracks;
}

/** Caption tracks from the first player client YouTube answers normally. */
export async function fetchCaptionTracks(videoId: string, clients: PlayerClient[] = PLAYER_CLIENTS): Promise<CaptionTrack[]> {
  let lastBlock: TranscriptError | null = null;
  for (const player of clients) {
    try {
      return await fetchCaptionTracksWith(videoId, player);
    } catch (error) {
      if (error instanceof TranscriptError && error.reason === "BLOCKED") {
        lastBlock = error;
        continue;
      }
      throw error;
    }
  }
  throw lastBlock ?? new TranscriptError("BLOCKED", "YouTube refused every transcript request from this server.");
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English", hi: "Hindi", es: "Spanish", pt: "Portuguese", fr: "French", de: "German",
  it: "Italian", ja: "Japanese", ko: "Korean", ta: "Tamil", te: "Telugu",
};

/**
 * Last resort when YouTube blocks caption access from this server: Gemini watches the public
 * video itself (it fetches YouTube links on Google's side) and writes the transcript.
 */
export async function transcribeWithGemini(
  videoId: string,
  language: string,
  client: GeminiClient = new GoogleGenAI({ apiKey: requireEnv("GEMINI_API_KEY") }),
): Promise<{ language: string; text: string }> {
  const target = language ? `in ${LANGUAGE_NAMES[base(language)] ?? language} (translate if the video is in another language)` : "in the language that is spoken";
  const failures: string[] = [];
  for (const model of geminiModels()) {
    try {
      const response = await client.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              { fileData: { fileUri: `https://www.youtube.com/watch?v=${videoId}`, mimeType: "video/*" } },
              {
                text:
                  `Transcribe everything that is said in this video, word for word, ${target}. ` +
                  'Answer with JSON: {"language": "<ISO 639-1 code of the transcript>", "text": "<the transcript as plain text, no timestamps or speaker labels>"}.',
              },
            ],
          },
        ],
        config: { responseMimeType: "application/json", mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW },
      });
      const parsed = parseJsonText(response.text) as { language?: unknown; text?: unknown };
      const text = typeof parsed.text === "string" ? parsed.text.replace(/\s+/g, " ").trim() : "";
      if (!text) throw new Error("empty transcript");
      return { language: typeof parsed.language === "string" && parsed.language ? parsed.language : language || "auto", text };
    } catch (error) {
      failures.push(`${model}: ${errorMessage(error)}`);
    }
  }
  throw new PipelineError("PROVIDER", `Gemini could not transcribe the video: ${failures.join("; ").slice(0, 300)}`);
}

/**
 * Like transcribeWithGemini, but asks Gemini for timed lines so clip moments can be picked.
 * Gemini's timestamps are approximate, so clip cuts made from them should be checked by eye.
 */
export async function transcribeWithGeminiTimed(
  videoId: string,
  client: GeminiClient = new GoogleGenAI({ apiKey: requireEnv("GEMINI_API_KEY") }),
): Promise<{ language: string; segments: TimedSegment[] }> {
  const failures: string[] = [];
  for (const model of geminiModels()) {
    try {
      const response = await client.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              { fileData: { fileUri: `https://www.youtube.com/watch?v=${videoId}`, mimeType: "video/*" } },
              {
                text:
                  "Transcribe everything that is said in this video, in the language that is spoken, as short timed lines of one sentence or phrase each. " +
                  'Answer with JSON: {"language": "<ISO 639-1 code>", "segments": [{"start": <seconds from the start of the video>, "end": <seconds>, "text": "<what is said>"}]}. ' +
                  "Times must be numbers in seconds, in increasing order, and match the video as closely as possible. No speaker labels.",
              },
            ],
          },
        ],
        config: { responseMimeType: "application/json", mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW },
      });
      const parsed = parseJsonText(response.text) as { language?: unknown; segments?: unknown };
      const raw = Array.isArray(parsed.segments) ? (parsed.segments as Array<Record<string, unknown>>) : [];
      const segments: TimedSegment[] = [];
      for (const item of raw) {
        const start = Number(item.start);
        const end = Number(item.end);
        const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
        if (!text || !Number.isFinite(start) || start < 0) continue;
        segments.push({ start, end: Number.isFinite(end) && end > start ? end : start + 3, text });
      }
      segments.sort((a, b) => a.start - b.start);
      if (!segments.length) throw new Error("no timed lines");
      return { language: typeof parsed.language === "string" && parsed.language ? parsed.language : "auto", segments };
    } catch (error) {
      failures.push(`${model}: ${errorMessage(error)}`);
    }
  }
  throw new PipelineError("PROVIDER", `Gemini could not transcribe the video with timings: ${failures.join("; ").slice(0, 300)}`);
}

const base = (code: string) => code.toLowerCase().split("-")[0];

/**
 * The track for the wanted language: an exact or same-language track (manual before automatic),
 * else any translatable track machine-translated by YouTube. With no language: English, else the first.
 */
export function pickTrack(tracks: CaptionTrack[], wanted: string): { track: CaptionTrack; translateTo: string | null } {
  const ordered = [...tracks].sort((a, b) => Number(a.kind === "asr") - Number(b.kind === "asr"));
  if (!wanted) return { track: ordered.find((t) => base(t.languageCode) === "en") ?? ordered[0], translateTo: null };
  const exact = ordered.find((t) => t.languageCode.toLowerCase() === wanted.toLowerCase()) ?? ordered.find((t) => base(t.languageCode) === base(wanted));
  if (exact) return { track: exact, translateTo: null };
  const translatable = ordered.find((t) => t.isTranslatable !== false);
  if (!translatable) throw new TranscriptError("NOT_FOUND", `No transcript in "${wanted}", and YouTube can't translate this video's captions.`);
  return { track: translatable, translateTo: wanted };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Plain text from YouTube's timedtext XML (classic <text> or srv3 <p>), whitespace cleaned. */
export function timedTextToPlain(xml: string): string {
  const parts: string[] = [];
  for (const m of xml.matchAll(/<(text|p)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    // decode twice: captions are often double-escaped (&amp;#39;)
    const inner = decodeEntities(decodeEntities(m[2].replace(/<[^>]+>/g, "")));
    if (inner.trim()) parts.push(inner);
  }
  return parts
    .join(" ")
    .replace(/\[(?:music|applause|laughter|música|aplausos)\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface TimedSegment {
  start: number; // seconds
  end: number;
  text: string;
}

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([\\d.]+)"`))?.[1];

/** Timed lines from YouTube's timedtext XML: classic `<text start dur>` (seconds) or srv3 `<p t d>` (ms). */
export function timedTextToSegments(xml: string): TimedSegment[] {
  const out: TimedSegment[] = [];
  for (const m of xml.matchAll(/<(text|p)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const [, tag, attrs, body] = m;
    const ms = tag === "p";
    const start = Number(attr(attrs, ms ? "t" : "start") ?? NaN) / (ms ? 1000 : 1);
    const dur = Number(attr(attrs, ms ? "d" : "dur") ?? 0) / (ms ? 1000 : 1);
    const text = decodeEntities(decodeEntities(body.replace(/<[^>]+>/g, "")))
      .replace(/\[(?:music|applause|laughter|música|aplausos)\]/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text && Number.isFinite(start)) out.push({ start, end: start + Math.max(dur, 0.5), text });
  }
  // Auto-captions overlap (roll-up); end each line where the next one starts.
  for (let i = 0; i < out.length - 1; i++) out[i].end = Math.min(out[i].end, Math.max(out[i].start + 0.3, out[i + 1].start));
  return out;
}

/** The source-language transcript with timings, for picking clip moments. Not cached. */
export async function getTimedTranscript(videoId: string): Promise<{ language: string; segments: TimedSegment[] }> {
  if (!VIDEO_ID.test(videoId)) throw new PipelineError("CONFLICT", "Invalid video id.");
  let tracks: CaptionTrack[];
  try {
    tracks = await fetchCaptionTracks(videoId);
  } catch (error) {
    if (!(error instanceof TranscriptError && error.reason === "BLOCKED") || !process.env.GEMINI_API_KEY) throw error;
    try {
      return await transcribeWithGeminiTimed(videoId);
    } catch (aiError) {
      throw new TranscriptError("BLOCKED", `${error.message} The AI fallback failed too: ${errorMessage(aiError)}`);
    }
  }
  const { track } = pickTrack(tracks, "");
  const url = new URL(track.baseUrl);
  url.searchParams.delete("fmt");
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch((error: unknown) => {
    throw new TranscriptError("BLOCKED", `Could not download captions: ${errorMessage(error)}`);
  });
  if (res.status === 429) throw new TranscriptError("BLOCKED", "YouTube is rate-limiting caption downloads.");
  if (!res.ok) throw new TranscriptError("UNAVAILABLE", `Caption download failed (${res.status}).`);
  const segments = timedTextToSegments(await res.text());
  if (!segments.length) throw new TranscriptError("NOT_FOUND", "The captions were empty.");
  return { language: track.languageCode, segments };
}

/** A transcript in the wanted language ("" = automatic), from the cache when we have one. */
export async function getTranscript(videoId: string, language = "", { refresh = false } = {}): Promise<Transcript> {
  if (!VIDEO_ID.test(videoId)) throw new PipelineError("CONFLICT", "Invalid video id.");
  if (!refresh) {
    const hit = await prisma.researchTranscript.findUnique({ where: { videoId_language: { videoId, language } } });
    if (hit) return { videoId, language: hit.actualLang, translated: hit.translated, text: hit.text, cached: true };
  }

  let tracks: CaptionTrack[];
  try {
    tracks = await fetchCaptionTracks(videoId);
  } catch (error) {
    if (!(error instanceof TranscriptError && error.reason === "BLOCKED") || !process.env.GEMINI_API_KEY) throw error;
    let ai: { language: string; text: string };
    try {
      ai = await transcribeWithGemini(videoId, language);
    } catch (aiError) {
      throw new TranscriptError("BLOCKED", `${error.message} The AI fallback failed too: ${errorMessage(aiError)}`);
    }
    await prisma.researchTranscript.upsert({
      where: { videoId_language: { videoId, language } },
      create: { videoId, language, actualLang: ai.language, translated: false, text: ai.text },
      update: { actualLang: ai.language, translated: false, text: ai.text, fetchedAt: new Date() },
    });
    return { videoId, language: ai.language, translated: false, text: ai.text, cached: false, source: "ai" };
  }

  const { track, translateTo } = pickTrack(tracks, language);
  const url = new URL(track.baseUrl);
  url.searchParams.delete("fmt");
  if (translateTo) url.searchParams.set("tlang", translateTo);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch((error: unknown) => {
    throw new TranscriptError("BLOCKED", `Could not download captions: ${errorMessage(error)}`);
  });
  if (res.status === 429) throw new TranscriptError("BLOCKED", "YouTube is rate-limiting caption downloads. Try again in a few minutes.");
  if (!res.ok) throw new TranscriptError("UNAVAILABLE", `Caption download failed (${res.status}).`);
  const text = timedTextToPlain(await res.text());
  if (!text) throw new TranscriptError("NOT_FOUND", "The captions were empty.");

  const actualLang = translateTo ?? track.languageCode;
  const translated = Boolean(translateTo);
  await prisma.researchTranscript.upsert({
    where: { videoId_language: { videoId, language } },
    create: { videoId, language, actualLang, translated, text },
    update: { actualLang, translated, text, fetchedAt: new Date() },
  });
  return { videoId, language: actualLang, translated, text, cached: false, source: "captions" };
}
