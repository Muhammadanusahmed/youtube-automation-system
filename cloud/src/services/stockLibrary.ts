import { optionalEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { pickVideoFile, type Orientation, type PexelsVideoFile } from "./visualFetcher";

/**
 * Real video clips from libraries that are safe for a monetized YouTube channel:
 *
 *   Pexels, Pixabay, Coverr   free stock video (API keys: PEXELS_API_KEY, PIXABAY_API_KEY, COVERR_API_KEY)
 *   Wikimedia Commons         freely licensed video (no key; CC BY / CC BY-SA need the credit we add)
 *   NASA                      public-domain NASA video (no key)
 *   Internet Archive          public-domain and CC BY films (no key)
 *
 * Pinterest is never searched: its videos are mostly other people's copyrighted uploads.
 *
 * Every source returns many candidates. The picker skips clips that are banned (used in this
 * video, used anywhere in the last 7 days, or rejected by the quality check), scores the rest
 * (relevance, frame fit, length, own sound) and picks among the best few, so the same search
 * doesn't always return the same clip.
 */

export type StockSource = "pexels" | "pixabay" | "coverr" | "wikimedia" | "nasa" | "archive";

export interface StockClip {
  /** Stable id across searches, e.g. "pexels:123", for the 7-day reuse rule. */
  key: string;
  source: StockSource;
  /** The mp4/webm to render. Empty until `resolve` ran, for sources that need a second request. */
  url: string;
  previewUrl: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  pageUrl: string;
  title: string;
  /** Description line, e.g. "Video by Jane on Pexels". */
  credit: string;
  /** Long archive films start a little way in, past their title cards. */
  startSeconds?: number;
  /** The file has a sound track (null = unknown). */
  hasAudio?: boolean | null;
  /** Position in its source's results (0 = most relevant). */
  rank: number;
  /** Fetch the playable file, for sources whose search doesn't return it. */
  resolve?: () => Promise<Partial<StockClip> | null>;
}

export interface ClipSearchOptions {
  orientation: Orientation;
  minDurationSeconds?: number;
  /** Clip keys and URLs that may not be used. */
  banned?: Set<string>;
  /** Random number source (tests pass a fixed one). */
  random?: () => number;
  /** Check the top candidates for a sound track and prefer ones with sound. Default true. */
  probeAudio?: boolean;
  /** Only these sources (default: every configured one). */
  sources?: StockSource[];
}

const UA = { "User-Agent": "LumenStudio/1.0 (automated video tool; contact via repository)" };
const TIMEOUT_MS = 20_000;

async function getJson<T>(source: string, url: string, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new PipelineError("PROVIDER", `${source} request failed: ${errorMessage(error)}`, { cause: error });
  }
  if (!res.ok) throw new PipelineError("PROVIDER", `${source} returned ${res.status}${res.status === 429 ? " (rate limit)" : ""}`);
  return (await res.json()) as T;
}

const q100 = (query: string) => query.replace(/\s+/g, " ").trim().slice(0, 100);
const stripHtml = (html: string | undefined) => (html ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

// ─────────────────────────────────────────────────────────────
// Sources
// ─────────────────────────────────────────────────────────────

interface PexelsVideo {
  id: number;
  duration: number;
  url: string;
  image: string;
  user?: { name?: string };
  video_files: PexelsVideoFile[];
}

export async function pexelsClips(query: string, orientation: Orientation): Promise<StockClip[]> {
  const key = optionalEnv("PEXELS_API_KEY");
  if (!key) return [];
  const params = new URLSearchParams({ query: q100(query), orientation, size: "medium", per_page: "30" });
  const data = await getJson<{ videos?: PexelsVideo[] }>("Pexels", `https://api.pexels.com/videos/search?${params}`, { Authorization: key });
  return (data.videos ?? []).flatMap((v, rank) => {
    const file = pickVideoFile(v.video_files, orientation);
    if (!file) return [];
    return [
      {
        key: `pexels:${v.id}`,
        source: "pexels" as const,
        url: file.link,
        previewUrl: v.image,
        width: file.width,
        height: file.height,
        durationSeconds: v.duration,
        pageUrl: v.url,
        title: query,
        credit: `Video by ${v.user?.name ?? "a Pexels creator"} on Pexels (${v.url})`,
        rank,
      },
    ];
  });
}

interface PixabayRendition {
  url: string;
  width: number;
  height: number;
  thumbnail?: string;
}
interface PixabayVideo {
  id: number;
  pageURL: string;
  duration: number;
  tags?: string;
  user?: string;
  videos: Partial<Record<"large" | "medium" | "small" | "tiny", PixabayRendition>>;
}

export async function pixabayClips(query: string, orientation: Orientation): Promise<StockClip[]> {
  const key = optionalEnv("PIXABAY_API_KEY");
  if (!key) return [];
  const params = new URLSearchParams({ key, q: q100(query), safesearch: "true", per_page: "40" });
  const data = await getJson<{ hits?: PixabayVideo[] }>("Pixabay", `https://pixabay.com/api/videos/?${params}`);
  return (data.hits ?? []).flatMap((v, rank) => {
    const all = Object.values(v.videos).filter((r): r is PixabayRendition => Boolean(r?.url && r.width && r.height));
    const score = (r: PixabayRendition) => {
      const short = Math.min(r.width, r.height);
      return short >= 1080 ? short - 1080 : (1080 - short) * 4;
    };
    const file = all.sort((a, b) => score(a) - score(b))[0];
    if (!file) return [];
    void orientation;
    return [
      {
        key: `pixabay:${v.id}`,
        source: "pixabay" as const,
        url: file.url,
        previewUrl: file.thumbnail ?? v.videos.medium?.thumbnail ?? null,
        width: file.width,
        height: file.height,
        durationSeconds: v.duration,
        pageUrl: v.pageURL,
        title: v.tags ?? query,
        credit: `Video by ${v.user ?? "a Pixabay creator"} on Pixabay (${v.pageURL})`,
        rank,
      },
    ];
  });
}

interface CoverrHit {
  id: string;
  title?: string;
  poster?: string;
  thumbnail?: string;
  is_vertical?: boolean;
  duration?: number | string;
  max_width?: number;
  max_height?: number;
  urls?: { mp4?: string; mp4_download?: string; mp4_preview?: string };
}

export async function coverrClips(query: string, orientation: Orientation): Promise<StockClip[]> {
  const key = optionalEnv("COVERR_API_KEY");
  if (!key) return [];
  const params = new URLSearchParams({ query: q100(query), urls: "true", page_size: "30" });
  const data = await getJson<{ hits?: CoverrHit[] }>("Coverr", `https://api.coverr.co/videos?${params}`, { "x-api-key": key });
  void orientation;
  return (data.hits ?? []).flatMap((v, rank) => {
    const url = v.urls?.mp4 || v.urls?.mp4_download;
    if (!url) return [];
    const vertical = Boolean(v.is_vertical);
    const w = v.max_width ?? (vertical ? 1080 : 1920);
    const h = v.max_height ?? (vertical ? 1920 : 1080);
    return [
      {
        key: `coverr:${v.id}`,
        source: "coverr" as const,
        url,
        previewUrl: v.poster ?? v.thumbnail ?? null,
        width: vertical ? Math.min(w, h) : Math.max(w, h),
        height: vertical ? Math.max(w, h) : Math.min(w, h),
        durationSeconds: v.duration === undefined ? null : Number(v.duration) || null,
        pageUrl: `https://coverr.co/videos/${v.id}`,
        title: v.title ?? query,
        credit: `Video from Coverr (https://coverr.co)`,
        rank,
      },
    ];
  });
}

interface CommonsPage {
  title: string;
  index?: number;
  imageinfo?: Array<{
    url: string;
    descriptionurl: string;
    width?: number;
    height?: number;
    duration?: number;
    mime?: string;
    extmetadata?: Record<string, { value?: string }>;
  }>;
}

/** Licenses a monetized channel may use with a credit (no NonCommercial, no NoDerivatives). */
export function freeLicense(license: string): boolean {
  const l = license.toLowerCase();
  if (/\bnc\b|non-?commercial|\bnd\b|no-?deriv/.test(l)) return false;
  return /public domain|\bpd\b|cc0|cc[- ]by|creative commons attribution|attribution|publicdomain|licenses\/by(-sa)?\//.test(l);
}

export async function wikimediaClips(query: string): Promise<StockClip[]> {
  if (optionalEnv("WIKIMEDIA_VIDEOS", "on") === "off") return [];
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrnamespace: "6",
    gsrsearch: `filetype:video ${q100(query)}`,
    gsrlimit: "20",
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
  });
  const data = await getJson<{ query?: { pages?: Record<string, CommonsPage> } }>("Wikimedia Commons", `https://commons.wikimedia.org/w/api.php?${params}`);
  const pages = Object.values(data.query?.pages ?? {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return pages.flatMap((page, rank) => {
    const info = page.imageinfo?.[0];
    if (!info || !/^video\/(webm|mp4)/.test(info.mime ?? "")) return [];
    const license = info.extmetadata?.LicenseShortName?.value ?? "";
    if (!freeLicense(license)) return [];
    const artist = stripHtml(info.extmetadata?.Artist?.value) || "Wikimedia Commons contributor";
    const title = page.title.replace(/^File:/, "").replace(/\.[a-z0-9]+$/i, "");
    return [
      {
        key: `wikimedia:${page.title}`,
        source: "wikimedia" as const,
        url: info.url,
        previewUrl: null,
        width: info.width ?? null,
        height: info.height ?? null,
        durationSeconds: info.duration ?? null,
        pageUrl: info.descriptionurl,
        title,
        credit: `"${title}" by ${artist}, ${license}, via Wikimedia Commons (${info.descriptionurl})`,
        rank,
      },
    ];
  });
}

interface NasaItem {
  href: string;
  data?: Array<{ nasa_id?: string; title?: string; center?: string }>;
  links?: Array<{ href?: string }>;
}

export async function nasaClips(query: string): Promise<StockClip[]> {
  if (optionalEnv("NASA_VIDEOS", "on") === "off") return [];
  const params = new URLSearchParams({ q: q100(query), media_type: "video", page_size: "20" });
  const data = await getJson<{ collection?: { items?: NasaItem[] } }>("NASA", `https://images-api.nasa.gov/search?${params}`);
  return (data.collection?.items ?? []).flatMap((item, rank) => {
    const meta = item.data?.[0];
    if (!meta?.nasa_id) return [];
    const page = `https://images.nasa.gov/details/${encodeURIComponent(meta.nasa_id)}`;
    return [
      {
        key: `nasa:${meta.nasa_id}`,
        source: "nasa" as const,
        url: "",
        previewUrl: item.links?.[0]?.href ?? null,
        width: 1920,
        height: 1080,
        durationSeconds: null,
        pageUrl: page,
        title: meta.title ?? query,
        credit: `"${meta.title ?? meta.nasa_id}" courtesy of NASA${meta.center ? ` ${meta.center}` : ""} (public domain, ${page})`,
        rank,
        resolve: async () => {
          const files = await getJson<string[]>("NASA", item.href);
          const pick = ["~medium.mp4", "~mobile.mp4", "~orig.mp4"].map((s) => files.find((f) => f.endsWith(s))).find(Boolean);
          return pick ? { url: pick.replace(/^http:/, "https:") } : null;
        },
      },
    ];
  });
}

interface ArchiveDoc {
  identifier: string;
  title?: string | string[];
  licenseurl?: string;
  creator?: string | string[];
}
interface ArchiveFile {
  name: string;
  format?: string;
  size?: string;
  length?: string;
  width?: string;
  height?: string;
}

/** "123.4" or "1:02:03" → seconds. */
export function archiveLength(length: string | undefined): number | null {
  if (!length) return null;
  if (/^\d+(\.\d+)?$/.test(length)) return Number(length);
  const parts = length.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

const ARCHIVE_MAX_BYTES = 250 * 1024 * 1024;

export async function archiveClips(query: string): Promise<StockClip[]> {
  if (optionalEnv("ARCHIVE_VIDEOS", "on") === "off") return [];
  const words = q100(query).replace(/[^\p{L}\p{N} ]+/gu, " ").trim();
  if (!words) return [];
  const q = `(${words}) AND mediatype:(movies) AND licenseurl:(*publicdomain* OR *licenses/by/* OR *licenses/by-sa/*)`;
  const params = new URLSearchParams({ q, rows: "12", output: "json" });
  for (const f of ["identifier", "title", "licenseurl", "creator"]) params.append("fl[]", f);
  const data = await getJson<{ response?: { docs?: ArchiveDoc[] } }>("Internet Archive", `https://archive.org/advancedsearch.php?${params}`);
  return (data.response?.docs ?? []).flatMap((doc, rank) => {
    const license = doc.licenseurl ?? "";
    if (!freeLicense(license)) return [];
    const title = (Array.isArray(doc.title) ? doc.title[0] : doc.title) ?? doc.identifier;
    const creator = Array.isArray(doc.creator) ? doc.creator[0] : doc.creator;
    const page = `https://archive.org/details/${doc.identifier}`;
    const licenseName = /publicdomain/.test(license) ? "public domain" : license.includes("by-sa") ? "CC BY-SA" : "CC BY";
    return [
      {
        key: `archive:${doc.identifier}`,
        source: "archive" as const,
        url: "",
        previewUrl: `https://archive.org/services/img/${doc.identifier}`,
        width: null,
        height: null,
        durationSeconds: null,
        pageUrl: page,
        title,
        credit: `"${title}"${creator ? ` by ${creator}` : ""}, ${licenseName}, via Internet Archive (${page})`,
        rank,
        resolve: async () => {
          const meta = await getJson<{ files?: ArchiveFile[] }>("Internet Archive", `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`);
          const mp4s = (meta.files ?? []).filter(
            (f) => f.name.toLowerCase().endsWith(".mp4") && Number(f.size ?? 0) > 0 && Number(f.size) <= ARCHIVE_MAX_BYTES,
          );
          // The smallest file that's still at least 480p, else the biggest small one.
          const sharp = mp4s.filter((f) => Math.min(Number(f.width ?? 0), Number(f.height ?? 0)) >= 480);
          const file = (sharp.length ? sharp : mp4s).sort((a, b) => Number(a.size) - Number(b.size))[0];
          if (!file) return null;
          const duration = archiveLength(file.length);
          return {
            url: `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${file.name.split("/").map(encodeURIComponent).join("/")}`,
            width: Number(file.width) || null,
            height: Number(file.height) || null,
            durationSeconds: duration,
            // Skip the opening titles of a long film.
            startSeconds: duration && duration > 90 ? Math.round(duration * 0.15) : undefined,
          };
        },
      },
    ];
  });
}

// ─────────────────────────────────────────────────────────────
// Sound track detection (reads only the first and last few hundred KB)
// ─────────────────────────────────────────────────────────────

/** An MP4 `hdlr` box of type `soun`, or a WebM audio codec id, in these bytes. */
export function bytesHaveAudioTrack(bytes: Uint8Array): boolean | null {
  const text = Buffer.from(bytes).toString("latin1");
  let sawHandler = false;
  for (let i = text.indexOf("hdlr"); i >= 0; i = text.indexOf("hdlr", i + 4)) {
    sawHandler = true;
    if (text.slice(i + 12, i + 16) === "soun") return true;
  }
  if (/A_(OPUS|VORBIS|AAC|MPEG)/.test(text)) return true;
  if (/V_(VP8|VP9|AV1)/.test(text)) return false; // a WebM header with only a video track
  return sawHandler ? false : null;
}

async function fetchRange(url: string, range: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(url, { headers: { ...UA, Range: range }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    // A server that ignores Range sends the whole file: read at most the first 512 KB of it.
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < 524_288) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    await reader.cancel().catch(() => {});
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

/** Whether the clip file has a sound track; null when it can't be told. */
export async function probeHasAudio(url: string): Promise<boolean | null> {
  const head = await fetchRange(url, "bytes=0-262143");
  if (!head) return null;
  const fromHead = bytesHaveAudioTrack(head);
  if (fromHead !== null) return fromHead;
  // MP4s that aren't "fast start" keep their track list at the end of the file.
  const tail = await fetchRange(url, "bytes=-524288");
  return tail ? bytesHaveAudioTrack(tail) : null;
}

// ─────────────────────────────────────────────────────────────
// Picking
// ─────────────────────────────────────────────────────────────

const SOURCES: Record<StockSource, (query: string, orientation: Orientation) => Promise<StockClip[]>> = {
  pexels: pexelsClips,
  pixabay: pixabayClips,
  coverr: coverrClips,
  wikimedia: (q) => wikimediaClips(q),
  nasa: (q) => nasaClips(q),
  archive: (q) => archiveClips(q),
};

/** Stock libraries with a key, plus the keyless archives. */
export function configuredSources(): StockSource[] {
  const list: StockSource[] = [];
  if (optionalEnv("PEXELS_API_KEY")) list.push("pexels");
  if (optionalEnv("PIXABAY_API_KEY")) list.push("pixabay");
  if (optionalEnv("COVERR_API_KEY")) list.push("coverr");
  list.push("wikimedia", "nasa", "archive");
  return list;
}

/** Search engines of the archives match loosely: keep their results only when the title shares a word with the search. */
const LOOSE: StockSource[] = ["wikimedia", "nasa", "archive"];
const SOURCE_WEIGHT: Record<StockSource, number> = { pexels: 1, pixabay: 0.95, coverr: 0.95, wikimedia: 0.75, nasa: 0.75, archive: 0.65 };

const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));

export function scoreClip(clip: StockClip, query: string, options: Pick<ClipSearchOptions, "orientation" | "minDurationSeconds">): number {
  let score = SOURCE_WEIGHT[clip.source] * (1 - Math.min(clip.rank, 30) / 40);
  if (clip.width && clip.height) {
    const portrait = clip.height >= clip.width;
    if (portrait === (options.orientation === "portrait")) score += 0.3;
  } else {
    score += 0.1;
  }
  const need = options.minDurationSeconds ?? 0;
  if (clip.durationSeconds === null || clip.durationSeconds === undefined) score += 0.1;
  else if (clip.durationSeconds >= need) score += 0.2;
  if (clip.hasAudio) score += 0.25;
  if (LOOSE.includes(clip.source)) {
    const shared = [...words(query)].filter((w) => words(clip.title).has(w)).length;
    score += Math.min(shared, 3) * 0.05;
  }
  return score;
}

/** Search every configured source for one phrase; a source that fails is skipped. */
export async function searchAllSources(query: string, options: ClipSearchOptions): Promise<{ clips: StockClip[]; errors: string[] }> {
  const sources = options.sources ?? configuredSources();
  const results = await Promise.allSettled(sources.map((s) => SOURCES[s](query, options.orientation)));
  const clips: StockClip[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") clips.push(...r.value);
    else errors.push(`${sources[i]}: ${errorMessage(r.reason)}`);
  });
  const q = words(query);
  const relevant = clips.filter((c) => !LOOSE.includes(c.source) || [...q].some((w) => words(c.title).has(w)));
  return { clips: relevant, errors };
}

const isBanned = (clip: StockClip, banned: Set<string>) => banned.has(clip.key) || (clip.url !== "" && banned.has(clip.url));

/**
 * The clip for a scene: tries each phrase in turn, and from the first phrase with usable results
 * picks among the best few (weighted towards the best), preferring clips with their own sound.
 */
export async function findSceneClip(
  queries: string[],
  options: ClipSearchOptions,
): Promise<{ clip: StockClip | null; query: string | null; errors: string[]; calls: number }> {
  const banned = options.banned ?? new Set<string>();
  const random = options.random ?? Math.random;
  const errors: string[] = [];
  let calls = 0;
  for (const query of queries.slice(0, 4)) {
    calls += (options.sources ?? configuredSources()).length;
    const found = await searchAllSources(query, options);
    errors.push(...found.errors);
    const seen = new Set<string>();
    let pool = found.clips.filter((c) => {
      if (isBanned(c, banned) || seen.has(c.key)) return false;
      seen.add(c.key);
      return true;
    });
    if (!pool.length) continue;
    pool.sort((a, b) => scoreClip(b, query, options) - scoreClip(a, query, options));
    pool = pool.slice(0, 8);

    // Resolve the files of the top few (archives need a second request) and check them for sound.
    const top: StockClip[] = [];
    for (const clip of pool) {
      if (top.length >= 5) break;
      let resolved = clip;
      if (!clip.url && clip.resolve) {
        const extra = await clip.resolve().catch(() => null);
        if (!extra?.url) continue;
        resolved = { ...clip, ...extra };
        if (isBanned(resolved, banned)) continue;
      }
      if (!resolved.url) continue;
      if (options.probeAudio !== false) resolved = { ...resolved, hasAudio: await probeHasAudio(resolved.url) };
      top.push(resolved);
    }
    if (!top.length) continue;
    top.sort((a, b) => scoreClip(b, query, options) - scoreClip(a, query, options));
    // Weighted pick among the best three: 1st 50%, 2nd 30%, 3rd 20%.
    const weights = [0.5, 0.3, 0.2].slice(0, Math.min(3, top.length));
    const sum = weights.reduce((a, b) => a + b, 0);
    let roll = random() * sum;
    let index = 0;
    for (; index < weights.length - 1; index++) {
      roll -= weights[index];
      if (roll < 0) break;
    }
    const { resolve: _resolve, ...clip } = top[index];
    void _resolve;
    return { clip, query, errors, calls };
  }
  return { clip: null, query: null, errors, calls };
}
