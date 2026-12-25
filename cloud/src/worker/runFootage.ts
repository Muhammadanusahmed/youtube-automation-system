import { spawn } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FOOTAGE_PATH, parseFootageSpec, type FootageSpec } from "../services/footageContract";

/**
 * GitHub Actions side of "real footage first": claims scenes waiting for footage one by one,
 * downloads just the planned section with yt-dlp, reframes it to the render's size (muted: our
 * narration plays over it), uploads it to the signed URL and reports back. Talks to the app only
 * through FOOTAGE_PATH; it never sees database or storage keys.
 */

export interface FootageWorkerConfig {
  appUrl: string;
  secret: string;
  cookiesFile?: string;
  /** Read YouTube cookies straight from a logged-in browser on this computer (yt-dlp --cookies-from-browser), e.g. "chrome" or "chrome:Profile 2". */
  cookiesBrowser?: string;
  /** Stop claiming new scenes after this long, so the job ends inside its timeout. */
  budgetMs: number;
}

export function readFootageWorkerConfig(env: Record<string, string | undefined> = process.env): FootageWorkerConfig {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  return {
    appUrl: need("APP_URL").replace(/\/+$/, ""),
    secret: need("RENDER_WEBHOOK_SECRET"),
    cookiesFile: env.YOUTUBE_COOKIES_FILE || undefined,
    cookiesBrowser: env.YOUTUBE_COOKIES_BROWSER?.trim() || undefined,
    budgetMs: 40 * 60 * 1000,
  };
}

interface FootageJob {
  sceneId: string;
  claimedAt: string;
  prompt: string;
  width: number;
  height: number;
  durationSeconds: number;
  upload: { url: string; method: "PUT"; headers: Record<string, string> };
}

async function call<T>(cfg: FootageWorkerConfig, body: unknown, attempts = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${cfg.appUrl}${FOOTAGE_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (res.ok) return JSON.parse(text) as T;
      last = new Error(`footage endpoint returned ${res.status}: ${text.slice(0, 300)}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => {
      err += d;
      if (err.length > 20_000) err = err.slice(-10_000);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.trim().split("\n").slice(-6).join(" | ")}`))));
  });
}

/** Fill a width x height frame: crop the source to that shape around focusX, then scale. */
export function fillFilter(src: { width: number; height: number }, out: { width: number; height: number }, focusX: number): string {
  const target = out.width / out.height;
  if (src.width / src.height > target) {
    const cropW = Math.floor((src.height * target) / 2) * 2;
    const x = Math.round(Math.max(0, Math.min(src.width - cropW, focusX * src.width - cropW / 2)));
    return `crop=${cropW}:${src.height}:${x}:0,scale=${out.width}:${out.height},setsar=1,fps=30`;
  }
  const cropH = Math.floor(src.width / target / 2) * 2;
  return `crop=${src.width}:${cropH}:0:(ih-${cropH})/2,scale=${out.width}:${out.height},setsar=1,fps=30`;
}

/** yt-dlp arguments for just the planned section (a little padding for an exact cut). */
export function downloadArgs(spec: FootageSpec, out: string, cookiesFile?: string, cookiesBrowser?: string): string[] {
  const from = Math.max(0, spec.start - 1);
  return [
    "--no-playlist",
    "--quiet",
    "--no-warnings",
    "-f",
    "bv*[height<=1080][ext=mp4]/bv*[height<=1080]/b[height<=1080]/b",
    "--download-sections",
    `*${from.toFixed(2)}-${(spec.end + 1).toFixed(2)}`,
    "--force-keyframes-at-cuts",
    "-o",
    out,
    ...(cookiesBrowser ? ["--cookies-from-browser", cookiesBrowser] : cookiesFile ? ["--cookies", cookiesFile] : []),
    `https://www.youtube.com/watch?v=${spec.videoId}`,
  ];
}

async function cutOne(cfg: FootageWorkerConfig, job: FootageJob, dir: string): Promise<void> {
  const spec = parseFootageSpec(job.prompt);
  if (!spec) throw new Error("The scene's footage plan is unreadable.");
  const raw = path.join(dir, `${job.sceneId}-src.mp4`);
  const out = path.join(dir, `${job.sceneId}.mp4`);
  await run("yt-dlp", downloadArgs(spec, raw, cfg.cookiesFile, cfg.cookiesBrowser));
  const probe = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", raw]);
  const [width, height] = probe.trim().split("x").map(Number);
  if (!width || !height) throw new Error("Could not read the downloaded video's size.");
  const offset = spec.start - Math.max(0, spec.start - 1);
  await run("ffmpeg", [
    "-y",
    "-ss", offset.toFixed(2),
    "-i", raw,
    "-t", (spec.end - spec.start).toFixed(2),
    "-vf", fillFilter({ width, height }, { width: job.width, height: job.height }, spec.focusX),
    "-an",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "21",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    out,
  ]);
  const bytes = await readFile(out);
  const put = await fetch(job.upload.url, { method: "PUT", headers: job.upload.headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(120_000) });
  if (!put.ok) throw new Error(`Upload failed with ${put.status}: ${(await put.text().catch(() => "")).slice(0, 200)}`);
}

export async function runFootageWorker(cfg: FootageWorkerConfig): Promise<{ done: number; failed: number }> {
  const started = Date.now();
  const dir = path.join(tmpdir(), "footage");
  await mkdir(dir, { recursive: true });
  let done = 0;
  let failed = 0;
  while (Date.now() - started < cfg.budgetMs) {
    const { job } = await call<{ job: FootageJob | null }>(cfg, { action: "claim" });
    if (!job) break;
    try {
      await cutOne(cfg, job, dir);
      await call(cfg, { action: "complete", report: { ok: true, sceneId: job.sceneId, claimedAt: job.claimedAt } });
      done++;
      console.log(`[footage] scene ${job.sceneId}: done`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`::warning::Footage for scene ${job.sceneId} failed: ${message}`);
      await call(cfg, { action: "complete", report: { ok: false, sceneId: job.sceneId, claimedAt: job.claimedAt, error: message.slice(0, 2000) } }).catch(() => {});
      failed++;
    } finally {
      await rm(path.join(dir, `${job.sceneId}-src.mp4`), { force: true });
      await rm(path.join(dir, `${job.sceneId}.mp4`), { force: true });
    }
  }
  return { done, failed };
}
