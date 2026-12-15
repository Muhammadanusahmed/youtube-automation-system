import { ClipJobStatus, ProjectStatus } from "@/generated/prisma/enums";
import { prisma } from "@/lib/prisma";
import { mailConfigured, sendEmail } from "./mailer";
import { countStuckVideos } from "./stuck";

/**
 * Lumen's watchdog: finds what would quietly stop the channel (no uploads for days, a free API
 * that stopped answering, YouTube quota, a disconnected channel, the autopilot not running at
 * all) and emails the operator what broke and how to fix it. Each problem is emailed at most once
 * a day while it lasts. Runs from the autopilot (hourly) and from Vercel's daily cron, which still
 * fires when the GitHub autopilot schedule itself has stopped.
 */

export const AUTOPILOT_HEARTBEAT = "AUTOPILOT";
const HOUR = 3_600_000;
/** No upload for this long on a posting channel is a problem. */
export const NO_UPLOAD_ALERT_MS = 36 * HOUR;
/** No autopilot step for this long means its GitHub schedule stopped. */
export const AUTOPILOT_SILENT_MS = 6 * HOUR;
const ERROR_WINDOW_MS = 12 * HOUR;
const REALERT_MS = 24 * HOUR;
const CHECK_INTERVAL_MS = HOUR;
const STUCK_ALERT_COUNT = 5;

export interface Problem {
  /** Stable id, so the same problem isn't emailed again within a day. */
  key: string;
  title: string;
  detail: string;
  fix: string;
}

interface ErrorPattern {
  key: string;
  test: RegExp;
  title: string;
  fix: string;
}

/** Known failure signatures in the autopilot log, with the fix in plain words. */
export const ERROR_PATTERNS: ErrorPattern[] = [
  {
    key: "youtube-quota",
    test: /quota(Exceeded)?|exceeded.*quota|dailyLimitExceeded/i,
    title: "YouTube API ka daily quota khatam",
    fix: "Ye kal khud reset ho jayega (Pakistan time subah takreeban 1 baje). Roz ho raha ho to posting schedule mein videos kam karein: har upload 1,600 units leta hai, aur din mein 10,000 milte hain.",
  },
  {
    key: "youtube-auth",
    test: /invalid_grant|revoked or expired|not connected to YouTube|reconnect the channel/i,
    title: "YouTube channel ka connection toot gaya",
    fix: "Studio → Channels → channel kholein → Connect YouTube dobara dabayein. Agar har hafte ho raha hai to Google Cloud Console mein OAuth consent screen ko 'In production' karein.",
  },
  {
    key: "gemini",
    test: /gemini|generativelanguage|RESOURCE_EXHAUSTED/i,
    title: "Gemini (AI) jawab nahi de raha",
    fix: "Free quota khatam ya Google ka server busy hai. Aksar kuch ghante mein khud theek ho jata hai. Roz ho to aistudio.google.com par quota dekhein, ya billing wala project ki key Vercel ke GEMINI_API_KEY mein daalein.",
  },
  {
    key: "voice",
    test: /edge-tts|text-to-speech|tts/i,
    title: "Awaaz (TTS) service fail ho rahi hai",
    fix: "edge-tts free service kabhi kabhi 403 deti hai. Channel ki voice ko Gemini voice (gemini:...) par kar dein, ya ELEVENLABS_API_KEY daalein.",
  },
  {
    key: "images",
    test: /pollinations|pexels/i,
    title: "Image service fail ho rahi hai",
    fix: "Pollinations limit par hai. pollinations.ai par free token bana kar POLLINATIONS_TOKEN Vercel mein daalein, ya channel ka visual source Stock video kar dein (PIXABAY_API_KEY ya PEXELS_API_KEY).",
  },
  {
    key: "github",
    test: /repository_dispatch|GITHUB_DISPATCH_TOKEN|github\.com.*(401|403|404)|Bad credentials/i,
    title: "GitHub render start nahi ho raha",
    fix: "Vercel mein GITHUB_DISPATCH_TOKEN expire ya ghalat hai, ya GITHUB_REPO_OWNER / GITHUB_REPO_NAME ghalat hain. Naya fine-grained token banayein (Contents: read and write).",
  },
  {
    key: "youtube-bot",
    test: /not a bot|sign in to confirm|YOUTUBE_COOKIES/i,
    title: "YouTube ne clip download rok diya (bot check)",
    fix: "GitHub repo → Settings → Secrets → Actions mein YOUTUBE_COOKIES secret update karein (alag Google account ki cookies.txt).",
  },
  {
    key: "config",
    test: /is not set\. Add it|not configured/i,
    title: "Koi setting (environment variable) missing hai",
    fix: "Error mein jo naam likha hai wo Vercel → Settings → Environment Variables mein daal kar redeploy karein.",
  },
];

const clip = (s: string, n = 220) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Group recent autopilot errors into known problems; anything unrecognised is one "other" problem. */
export function classifyErrors(messages: string[]): Problem[] {
  const found = new Map<string, { pattern: ErrorPattern | null; samples: string[] }>();
  for (const message of messages) {
    const pattern = ERROR_PATTERNS.find((p) => p.test.test(message)) ?? null;
    const key = pattern?.key ?? "other";
    const entry = found.get(key) ?? { pattern, samples: [] };
    entry.samples.push(message);
    found.set(key, entry);
  }
  return [...found.entries()].map(([key, { pattern, samples }]) => ({
    key: `errors:${key}`,
    title: pattern?.title ?? "Autopilot mein errors aa rahe hain",
    detail: `Pichle 12 ghante mein ${samples.length} dafa. Misal: ${clip(samples[0])}`,
    fix: pattern?.fix ?? "Studio ka dashboard → Autopilot activity dekhein, ya Claude ko ye email forward kar dein.",
  }));
}

export async function collectProblems(now: Date = new Date()): Promise<Problem[]> {
  const problems: Problem[] = [];

  // 1. The autopilot itself stopped (GitHub pauses schedules after 60 days without a push, or a secret broke).
  const beat = await prisma.workerHeartbeat.findUnique({ where: { engine: AUTOPILOT_HEARTBEAT } });
  const autopilotOn = await prisma.channel.count({ where: { isActive: true, OR: [{ autopilot: true }, { autoPublish: true }] } });
  if (autopilotOn && (!beat || now.getTime() - beat.seenAt.getTime() > AUTOPILOT_SILENT_MS)) {
    problems.push({
      key: "autopilot-silent",
      title: "Autopilot chal hi nahi raha",
      detail: beat ? `Aakhri dafa ${Math.round((now.getTime() - beat.seenAt.getTime()) / HOUR)} ghante pehle chala tha.` : "Abhi tak ek dafa bhi report nahi kiya.",
      fix: "GitHub repo → Actions → Autopilot dekhein. Agar 'disabled' likha hai to 'Enable workflow' dabayein (GitHub 60 din bina push ke schedule band kar deta hai). Run fail hai to APP_URL aur RENDER_WEBHOOK_SECRET secrets check karein.",
    });
  }

  // 2. Posting channels with no upload for too long.
  const channels = await prisma.channel.findMany({
    where: { isActive: true, autoPublish: true, postingCron: { not: null } },
    select: { id: true, name: true, oauthRefreshTokenEnc: true, createdAt: true },
  });
  for (const channel of channels) {
    const last = await prisma.videoProject.findFirst({
      where: { channelId: channel.id, status: ProjectStatus.PUBLISHED },
      orderBy: { publishedAt: "desc" },
      select: { publishedAt: true },
    });
    const since = last?.publishedAt ?? channel.createdAt;
    if (now.getTime() - since.getTime() > NO_UPLOAD_ALERT_MS) {
      const days = Math.floor((now.getTime() - since.getTime()) / (24 * HOUR));
      problems.push({
        key: `no-upload:${channel.id}`,
        title: `${channel.name} par ${days ? `${days} din` : "36 ghante"} se koi upload nahi`,
        detail: last ? `Aakhri upload ${since.toISOString().slice(0, 16).replace("T", " ")} UTC.` : "Is channel par abhi tak koi upload nahi hua.",
        fix: "Studio → Stuck page dekhein ke videos kahan ruki hain. Neeche diye errors ka fix pehle karein.",
      });
    }
  }

  // 3. Channels that should post but lost their YouTube connection.
  const disconnected = await prisma.channel.findMany({
    where: { isActive: true, autopilot: true, oauthRefreshTokenEnc: null },
    select: { id: true, name: true },
  });
  for (const channel of disconnected) {
    problems.push({
      key: `disconnected:${channel.id}`,
      title: `${channel.name} YouTube se connected nahi`,
      detail: "Autopilot videos bana raha hai lekin upload nahi kar sakta.",
      fix: "Studio → Channels → channel → Connect YouTube, phir Auto-publish on karein.",
    });
  }

  // 4. Uploads YouTube kept private.
  const locked = await prisma.videoProject.count({ where: { youtubeLocked: true, publishedAt: { gte: new Date(now.getTime() - 7 * 24 * HOUR) } } });
  if (locked) {
    problems.push({
      key: "locked-private",
      title: `${locked} video${locked === 1 ? "" : "s"} YouTube ne private rakhi`,
      detail: "Upload hui lekin public nahi hui, is liye in par views nahi aayenge.",
      fix: "YouTube Studio mein in videos ko khud Public karein, aur Google Cloud project ka YouTube API audit form bharein (cloud/docs/youtube-api-audit.md).",
    });
  }

  // 5. Errors in the autopilot log.
  const errors = await prisma.autopilotEvent.findMany({
    where: { level: "error", createdAt: { gte: new Date(now.getTime() - ERROR_WINDOW_MS) }, NOT: { action: "alert" } },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: { message: true },
  });
  // One-off hiccups are normal on free services; three of a kind is a pattern.
  problems.push(...classifyErrors(errors.map((e) => e.message)).filter((p) => Number(p.detail.match(/(\d+) dafa/)?.[1] ?? 0) >= 3));

  // 6. Many half-finished videos.
  const stuck = await countStuckVideos(now);
  if (stuck >= STUCK_ALERT_COUNT) {
    problems.push({
      key: "stuck",
      title: `${stuck} videos adhoori atki hain`,
      detail: "Ye videos aage nahi barh rahi.",
      fix: "Studio → Stuck page par wajah dekhein; Retry all ya Trash all dabayein.",
    });
  }

  // 7. Clip renders failing.
  const failedClips = await prisma.clipJob
    .count({ where: { status: ClipJobStatus.FAILED, updatedAt: { gte: new Date(now.getTime() - 24 * HOUR) } } })
    .catch(() => 0);
  if (failedClips >= 2) {
    problems.push({
      key: "clips-failed",
      title: `Pichle 24 ghante mein ${failedClips} clip jobs fail`,
      detail: "Daily clips nahi ban rahe.",
      fix: "Studio → Clips mein fail job kholein, lal error parhein. 'not a bot' ho to YOUTUBE_COOKIES secret update karein.",
    });
  }

  return problems;
}

/** Problems not yet emailed in the last day. */
async function newProblems(problems: Problem[], now: Date): Promise<Problem[]> {
  if (!problems.length) return [];
  const recent = await prisma.autopilotEvent.findMany({
    where: { action: "alert", level: "info", createdAt: { gte: new Date(now.getTime() - REALERT_MS) } },
    select: { message: true },
  });
  const sent = new Set(recent.flatMap((e) => [...e.message.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1])));
  return problems.filter((p) => !sent.has(p.key));
}

export function buildAlertEmail(problems: Problem[], appUrl: string | undefined) {
  const subject = problems.length === 1 ? `Lumen alert: ${problems[0].title}` : `Lumen alert: ${problems.length} masle channel ko rok rahe hain`;
  const text = [
    "Assalam o Alaikum Hamza,",
    "",
    "Lumen ko ye masle mile hain jo channel ki uploads rok sakte hain:",
    "",
    ...problems.flatMap((p, i) => [`${i + 1}. ${p.title}`, `   Kya hua: ${p.detail}`, `   Kya karna hai: ${p.fix}`, ""]),
    appUrl ? `Studio: ${appUrl.replace(/\/+$/, "")}/stuck` : "",
    "Har masla din mein ek dafa yaad dilaya jayega jab tak theek na ho.",
    "",
    "- Lumen",
  ].join("\n");
  return { subject, text };
}

export interface HealthResult {
  problems: Problem[];
  emailed: Problem[];
  emailError?: string;
}

/** Find problems and email the new ones. `force` skips the hourly pacing (daily cron). */
export async function runHealthCheck(now: Date = new Date(), { force = false } = {}): Promise<HealthResult | null> {
  if (!force) {
    const lastCheck = await prisma.workerHeartbeat.findUnique({ where: { engine: "HEALTH" } });
    if (lastCheck && now.getTime() - lastCheck.seenAt.getTime() < CHECK_INTERVAL_MS) return null;
  }
  await prisma.workerHeartbeat.upsert({ where: { engine: "HEALTH" }, create: { engine: "HEALTH", seenAt: now }, update: { seenAt: now } });

  const problems = await collectProblems(now);
  const fresh = await newProblems(problems, now);
  if (!fresh.length) return { problems, emailed: [] };
  if (!mailConfigured()) {
    // Still recorded once a day, so the dashboard's activity shows it even without email.
    // Not bracketed: once email is set up, these problems are emailed right away.
    const noted = await prisma.autopilotEvent.count({
      where: { action: "alert", level: "error", createdAt: { gte: new Date(now.getTime() - REALERT_MS) } },
    });
    if (!noted) {
      await prisma.autopilotEvent.create({
        data: { level: "error", action: "alert", message: `Email alerts are off (set RESEND_API_KEY and ALERT_EMAIL). Problems: ${fresh.map((p) => p.title).join("; ")}`.slice(0, 2000) },
      });
    }
    return { problems, emailed: [], emailError: "not configured" };
  }
  const { subject, text } = buildAlertEmail(fresh, studioUrl());
  const result = await sendEmail({ subject, text });
  if (result.sent) {
    await prisma.autopilotEvent.create({ data: { level: "info", action: "alert", message: `Emailed: ${fresh.map((p) => `[${p.key}] ${p.title}`).join("; ")}`.slice(0, 2000) } });
    return { problems, emailed: fresh };
  }
  return { problems, emailed: [], emailError: result.error };
}

/** The Studio's address: APP_URL if set, else the production domain Vercel provides. */
export function studioUrl(): string | undefined {
  const app = process.env.APP_URL?.trim();
  if (app) return app;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return host ? `https://${host}` : undefined;
}

/** A test email, to check the setup from the Studio. */
export async function sendTestAlert(now: Date = new Date()): Promise<{ sent: boolean; error?: string; problems: Problem[] }> {
  if (!mailConfigured()) return { sent: false, error: "RESEND_API_KEY ya ALERT_EMAIL Vercel mein set nahi.", problems: [] };
  const problems = await collectProblems(now);
  const status = problems.length
    ? ["Is waqt ye masle hain:", "", ...problems.flatMap((p, i) => [`${i + 1}. ${p.title}`, `   Kya karna hai: ${p.fix}`, ""])]
    : ["Is waqt koi masla nahi. Sab theek chal raha hai."];
  const url = studioUrl();
  const result = await sendEmail({
    subject: "Lumen test email: alerts chal rahe hain",
    text: ["Assalam o Alaikum Hamza,", "", "Ye test email hai. Jab bhi koi masla aayega, Lumen isi tarah email karega.", "", ...status, url ? `Studio: ${url.replace(/\/+$/, "")}/stuck` : "", "", "- Lumen"].join("\n"),
  });
  return { ...result, problems };
}

/** Called on every autopilot step, so a silent autopilot can be told apart from an idle one. */
export async function recordAutopilotHeartbeat(now: Date = new Date()) {
  await prisma.workerHeartbeat.upsert({ where: { engine: AUTOPILOT_HEARTBEAT }, create: { engine: AUTOPILOT_HEARTBEAT, seenAt: now }, update: { seenAt: now } });
}
