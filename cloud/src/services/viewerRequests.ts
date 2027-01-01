import { z } from "zod";
import type { Channel } from "@/generated/prisma/client";
import { ProjectStatus } from "@/generated/prisma/enums";
import { optionalEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";
import { MANAGE_SCOPE, getChannelAccessToken } from "./youtube";

/**
 * Viewer requests: when a viewer asks for a video in the comments ("do one on the map size"),
 * the channel makes it for them.
 *   1. Every 6 hours the channel's new comments are read (1 quota unit) and Gemini picks out real
 *      requests for a video in the niche, never spam or insults.
 *   2. The next topic Gemini plans is the open request with the most likes (so, as the channel
 *      grows, the top comments decide first).
 *   3. Once that video is published, the channel replies to the viewer's comment with the link, so
 *      YouTube notifies them. VIEWER_REPLIES=off keeps the videos and skips the replies.
 */

const DAY = 86_400_000;
export const REQUEST_ACTION = "viewerrequest";
export const VIEWER_HEARTBEAT = "VIEWER_REQUESTS";
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_MAX_AGE_MS = 30 * DAY;

export interface ViewerRequest {
  commentId: string;
  videoId: string;
  author: string;
  request: string;
  likes: number;
  status: "open" | "planned" | "answered";
  projectId?: string;
  /** Videos started for it that had to move to another topic (no footage); given up after two. */
  tries?: number;
}

export interface ViewerComment {
  id: string;
  videoId: string;
  author: string;
  authorChannelId: string | null;
  text: string;
  likes: number;
  publishedAt: Date;
}

type ViewerChannel = Pick<Channel, "id" | "name" | "niche" | "language" | "oauthRefreshTokenEnc" | "youtubeChannelId" | "oauthScopes">;

async function yt<T>(path: string, token: string, init: { params?: Record<string, string>; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(init.params ?? {})}`, {
    method: init.body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new PipelineError("PROVIDER", `YouTube ${path} failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return (await res.json()) as T;
}

/** The newest top-level comments on the channel's videos, newer than `since`, not our own. */
export async function fetchNewComments(channel: ViewerChannel, token: string, since: Date): Promise<ViewerComment[]> {
  if (!channel.youtubeChannelId) return [];
  const body = await yt<{
    items?: Array<{
      snippet?: {
        videoId?: string;
        topLevelComment?: {
          id?: string;
          snippet?: { authorDisplayName?: string; authorChannelId?: { value?: string }; textOriginal?: string; textDisplay?: string; likeCount?: number; publishedAt?: string };
        };
      };
    }>;
  }>("commentThreads", token, {
    params: { part: "snippet", allThreadsRelatedToChannelId: channel.youtubeChannelId, order: "time", maxResults: "100", textFormat: "plainText" },
  });
  const out: ViewerComment[] = [];
  for (const item of body.items ?? []) {
    const top = item.snippet?.topLevelComment;
    const c = top?.snippet;
    if (!top?.id || !item.snippet?.videoId || !c) continue;
    const publishedAt = new Date(c.publishedAt ?? 0);
    if (publishedAt.getTime() <= since.getTime()) continue;
    if (c.authorChannelId?.value && c.authorChannelId.value === channel.youtubeChannelId) continue;
    out.push({
      id: top.id,
      videoId: item.snippet.videoId,
      author: c.authorDisplayName ?? "",
      authorChannelId: c.authorChannelId?.value ?? null,
      text: (c.textOriginal ?? c.textDisplay ?? "").slice(0, 500),
      likes: c.likeCount ?? 0,
      publishedAt,
    });
  }
  return out;
}

const ExtractSchema = z.object({
  requests: z
    .array(z.object({ comment: z.number().int().describe("The comment's number."), request: z.string().describe("The video the viewer wants, as a short topic.") }))
    .describe("Only comments that ask for a specific video or subject. Empty when none do."),
});

/** Gemini picks out the comments that ask for a video in the niche. */
export async function extractRequests(comments: ViewerComment[], niche: string, client?: GeminiClient): Promise<Array<{ comment: ViewerComment; request: string }>> {
  if (!comments.length) return [];
  const list = comments.slice(0, 100);
  const { value } = await generateGeminiJson({
    task: "Viewer requests",
    systemInstruction:
      "You read YouTube comments for a channel and find viewers asking for a video. Only a clear request for a subject counts (\"make one on the map size\", \"can you do police AI next?\"). Ignore praise, questions about the current video, spam, self-promotion, insults, and anything outside the niche, unsafe or about real private people.",
    prompt: [`Channel niche: ${niche}`, "Comments:", ...list.map((c, i) => `${i + 1}. ${c.text.replace(/\s+/g, " ")}`)].join("\n"),
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(ExtractSchema)),
    parse: (text) => ExtractSchema.parse(parseJsonText(text)),
    client,
  });
  const seen = new Set<number>();
  return value.requests
    .filter((r) => r.comment >= 1 && r.comment <= list.length && r.request.trim() && !seen.has(r.comment) && seen.add(r.comment))
    .map((r) => ({ comment: list[r.comment - 1], request: r.request.trim().slice(0, 200) }));
}

function readRequest(message: string): ViewerRequest | null {
  try {
    const v = JSON.parse(message) as ViewerRequest;
    return v && typeof v.commentId === "string" && typeof v.request === "string" ? v : null;
  } catch {
    return null;
  }
}

async function requestEvents(channelId: string, now: Date) {
  const rows = await prisma.autopilotEvent.findMany({
    where: { channelId, action: REQUEST_ACTION, createdAt: { gte: new Date(now.getTime() - REQUEST_MAX_AGE_MS) } },
    orderBy: { createdAt: "desc" },
    take: 300,
    select: { id: true, message: true },
  });
  return rows.map((r) => ({ id: r.id, value: readRequest(r.message) })).filter((r): r is { id: string; value: ViewerRequest } => Boolean(r.value));
}

/** The open request the next video should answer: most likes first, then the oldest. */
export async function nextViewerRequest(channelId: string, now: Date = new Date()): Promise<{ eventId: string; request: ViewerRequest } | null> {
  const open = (await requestEvents(channelId, now)).filter((r) => r.value.status === "open" && (r.value.tries ?? 0) < 2);
  if (!open.length) return null;
  const best = open.reduce((a, b) => (b.value.likes >= a.value.likes ? b : a)); // rows are newest first, so ties go to the oldest
  return { eventId: best.id, request: best.value };
}

export async function markRequestPlanned(eventId: string, request: ViewerRequest, projectId: string): Promise<void> {
  await prisma.autopilotEvent.update({ where: { id: eventId }, data: { message: JSON.stringify({ ...request, status: "planned", projectId }) } });
}

/** The project moved to another topic: its request goes back in the queue (see ViewerRequest.tries). */
export async function releaseRequests(projectId: string, channelId: string, now: Date = new Date()): Promise<void> {
  for (const r of await requestEvents(channelId, now)) {
    if (r.value.status !== "planned" || r.value.projectId !== projectId) continue;
    const { projectId: _dropped, ...rest } = r.value;
    void _dropped;
    await prisma.autopilotEvent.update({ where: { id: r.id }, data: { message: JSON.stringify({ ...rest, status: "open", tries: (r.value.tries ?? 0) + 1 }) } });
  }
}

export function replyText(request: ViewerRequest, videoId: string): string {
  const name = request.author.replace(/^@/, "").trim();
  return `${name ? `@${name} ` : ""}You asked for it, so we made it: https://youtu.be/${videoId} Thanks for the idea!`;
}

function repliesEnabled(): boolean {
  return optionalEnv("VIEWER_REPLIES", "on") !== "off";
}

/** Read new comments, save the requests, and reply to viewers whose video is out. At most every 6 hours. */
export async function runViewerRequests(now: Date = new Date(), client?: GeminiClient): Promise<{ found: number; answered: number }> {
  const beat = await prisma.workerHeartbeat.findUnique({ where: { engine: VIEWER_HEARTBEAT } });
  if (beat && now.getTime() - beat.seenAt.getTime() < INTERVAL_MS) return { found: 0, answered: 0 };
  await prisma.workerHeartbeat.upsert({ where: { engine: VIEWER_HEARTBEAT }, create: { engine: VIEWER_HEARTBEAT, seenAt: now }, update: { seenAt: now } });
  const since = beat?.seenAt ?? new Date(now.getTime() - 7 * DAY);
  const channels = await prisma.channel.findMany({
    where: { autopilot: true, isActive: true, oauthRefreshTokenEnc: { not: null }, youtubeChannelId: { not: null } },
    select: { id: true, name: true, niche: true, language: true, oauthRefreshTokenEnc: true, youtubeChannelId: true, oauthScopes: true },
    take: 5,
  });
  let found = 0;
  let answered = 0;
  for (const channel of channels) {
    try {
      const token = await getChannelAccessToken(channel);
      const known = await requestEvents(channel.id, now);
      const comments = (await fetchNewComments(channel, token, since)).filter((c) => !known.some((k) => k.value.commentId === c.id));
      for (const { comment, request } of await extractRequests(comments, channel.niche, client)) {
        const value: ViewerRequest = { commentId: comment.id, videoId: comment.videoId, author: comment.author, request, likes: comment.likes, status: "open" };
        await prisma.autopilotEvent.create({ data: { action: REQUEST_ACTION, level: "info", message: JSON.stringify(value), channelId: channel.id } });
        found++;
      }

      // Replying needs the "manage your YouTube account" permission; channels connected without it skip this.
      if (!repliesEnabled() || !channel.oauthScopes.includes(MANAGE_SCOPE)) continue;
      const planned = known.filter((k) => k.value.status === "planned" && k.value.projectId);
      if (!planned.length) continue;
      const published = await prisma.videoProject.findMany({
        where: { id: { in: planned.map((p) => p.value.projectId!) }, status: ProjectStatus.PUBLISHED, youtubeVideoId: { not: null } },
        select: { id: true, youtubeVideoId: true },
      });
      for (const p of planned) {
        const project = published.find((x) => x.id === p.value.projectId);
        if (!project) continue;
        let note: string;
        try {
          await yt("comments", token, { params: { part: "snippet" }, body: { snippet: { parentId: p.value.commentId, textOriginal: replyText(p.value, project.youtubeVideoId!) } } });
          note = `Replied to ${p.value.author || "a viewer"} with the video they asked for: "${p.value.request}".`;
          answered++;
        } catch (error) {
          // A deleted comment or a closed thread: don't try again every run.
          note = `Couldn't reply to ${p.value.author || "a viewer"} about "${p.value.request}": ${errorMessage(error).slice(0, 200)}`;
        }
        await prisma.autopilotEvent.update({ where: { id: p.id }, data: { message: JSON.stringify({ ...p.value, status: "answered" }) } });
        await prisma.autopilotEvent.create({ data: { action: "viewerreply", level: "info", message: note, channelId: channel.id, projectId: project.id } });
      }
    } catch (error) {
      // Comments are a bonus: a failed read only waits for the next run.
      console.error(`Viewer requests for ${channel.name} failed: ${errorMessage(error)}`);
    }
  }
  return { found, answered };
}
