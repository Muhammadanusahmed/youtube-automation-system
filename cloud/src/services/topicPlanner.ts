import { z } from "zod";
import type { VideoFormat } from "@/generated/prisma/enums";
import { tiredWordsIn } from "./topicGuard";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";

/** Gemini picks the next video for a channel when the operator's topic backlog is empty. */

const TopicSchema = z.object({
  topic: z.string().min(8).max(200).describe("One specific video idea, phrased the way a viewer would search for it."),
  angle: z.string().max(300).describe("The hook or unique angle that makes this worth watching."),
});

const TOPIC_JSON_SCHEMA = sanitizeSchema(z.toJSONSchema(TopicSchema));

export interface TopicRequest {
  niche: string;
  targetAudience?: string | null;
  language?: string;
  format: VideoFormat;
  channelPrompt?: string | null;
  /** Gemini's lessons from the channel's YouTube stats (see analytics.ts). */
  performanceNotes?: string | null;
  /** Growth goal brief and the Growth Lab mastermind's strategy (see growthGoal.ts). */
  growth?: string | null;
  /** The trend radar's brief: what wins in the niche this week and which of our videos to build on. */
  trends?: string | null;
  /** Overused or underperforming subject words (topicGuard): a topic using one is refused. */
  tiredWords?: string[];
  /** Titles of the channel's best videos, to build on. */
  winners?: string[];
  /** Try a subject the channel has never covered. */
  experiment?: boolean;
  /** Newest first. The planner must not repeat or paraphrase these. */
  recentTopics: string[];
}

const normalise = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function buildTopicPrompt(req: TopicRequest): { system: string; prompt: string } {
  const system = [
    `You plan videos for a faceless YouTube channel in the "${req.niche}" niche.`,
    "Propose exactly one video topic: specific, genuinely useful or surprising, and answerable accurately without live data.",
    "Avoid clickbait that the video can't deliver, medical or financial advice framed as instructions, and anything about real private individuals.",
    req.channelPrompt?.trim() ? `Channel style guide:\n${req.channelPrompt.trim()}` : "",
    req.performanceNotes?.trim() ? `Lessons from this channel's YouTube performance (apply them):\n${req.performanceNotes.trim()}` : "",
    req.growth?.trim() ?? "",
    req.trends?.trim()
      ? `Trend radar from real YouTube data this week. Prefer a topic that rides one of these hot subjects or doubles down on one of our winners, with our own angle:\n${req.trends.trim()}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const prompt = [
    `Format: ${req.format === "SHORT" ? "a YouTube Short under 60 seconds" : "a 6-8 minute long-form video"}.`,
    req.targetAudience?.trim() ? `Audience: ${req.targetAudience.trim()}.` : "",
    `Write the topic in language: ${req.language ?? "en"}.`,
    req.tiredWords?.length
      ? `Banned subjects (overdone lately or viewers didn't watch them): ${req.tiredWords.join(", ")}. Do not use these words or these subjects at all; pick something clearly different.`
      : "",
    req.experiment
      ? "This video is an experiment: pick a subject this channel has never covered, still in the niche, that the trend radar or the niche's audience suggests could do well."
      : req.winners?.length
        ? `Our best videos so far (make something viewers of these would also click, without repeating them):\n${req.winners.map((w) => `- ${w}`).join("\n")}`
        : "",
    req.recentTopics.length
      ? `Already covered (do not repeat or closely paraphrase):\n${req.recentTopics.slice(0, 40).map((t) => `- ${t}`).join("\n")}`
      : "This is the channel's first video.",
  ]
    .filter(Boolean)
    .join("\n");
  return { system, prompt };
}

export function parseTopic(text: string | undefined, recentTopics: string[], guard?: { tiredWords?: string[]; niche?: string }): string {
  const parsed = TopicSchema.safeParse(parseJsonText(text));
  if (!parsed.success) throw new Error(`Gemini topic did not match the schema: ${z.prettifyError(parsed.error)}`);
  const topic = parsed.data.topic.replace(/\s+/g, " ").trim();
  if (recentTopics.some((t) => normalise(t) === normalise(topic))) {
    throw new Error(`Gemini repeated a recent topic: "${topic}"`); // retried by generateGeminiJson
  }
  const tired = guard?.tiredWords?.length ? tiredWordsIn(topic, guard.tiredWords, guard.niche ?? "") : [];
  if (tired.length) throw new Error(`Gemini picked an overdone subject (${tired.join(", ")}): "${topic}"`); // retried
  return topic;
}

export async function proposeTopic(
  req: TopicRequest,
  options: { client?: GeminiClient; models?: string[]; retryDelayMs?: number } = {},
): Promise<{ topic: string; model: string }> {
  const { system, prompt } = buildTopicPrompt(req);
  const { model, value } = await generateGeminiJson({
    task: "Topic planning",
    systemInstruction: system,
    prompt,
    responseJsonSchema: TOPIC_JSON_SCHEMA,
    parse: (text) => parseTopic(text, req.recentTopics, { tiredWords: req.tiredWords, niche: req.niche }),
    ...options,
  });
  return { topic: value, model };
}
