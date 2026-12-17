import { z } from "zod";
import { generateGeminiJson, parseJsonText, sanitizeSchema, type GeminiClient } from "./gemini";

/**
 * When no library has a clip for a scene, Gemini helps before the video gives up:
 *  1. new search phrases (other words, broader shots of the same idea),
 *  2. if that fails too, the scene's narration reworded around something that can be filmed,
 *     keeping its meaning and its place in the story.
 */

const QueriesSchema = z.object({
  searchQueries: z.array(z.string().min(1)).min(1).max(4).describe("2-5 word English stock video searches naming visible things."),
});

const NarrationSchema = z.object({
  narration: z.string().min(1).describe("The reworded narration, same language, about the same length."),
  searchQueries: z.array(z.string().min(1)).min(1).max(3).describe("2-5 word English stock video searches for the new shot."),
});

export interface RewriteInput {
  topic: string;
  narration: string;
  language: string;
  tried: string[];
}

export async function rewriteSearchQueries(input: RewriteInput, options: { client?: GeminiClient } = {}): Promise<string[]> {
  const { value } = await generateGeminiJson({
    task: "Search rewrite",
    systemInstruction:
      "You find stock video footage. Stock libraries (Pexels, Pixabay, Coverr, Wikimedia Commons, NASA, Internet Archive) are searched with short English phrases naming what is visible.",
    prompt: [
      `Video topic: ${input.topic}`,
      `Narration of the shot: ${input.narration}`,
      `These searches found nothing usable: ${input.tried.join("; ")}`,
      "Write up to 4 different searches likely to find a real video clip that fits this narration: other words, a wider or more common shot of the same idea, a related everyday scene. Never repeat a tried search.",
    ].join("\n"),
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(QueriesSchema)),
    parse: (text) => QueriesSchema.parse(parseJsonText(text)),
    ...options,
  });
  const tried = new Set(input.tried.map((t) => t.toLowerCase()));
  return value.searchQueries.map((q) => q.trim()).filter((q) => q && !tried.has(q.toLowerCase()));
}

export async function rewriteNarration(input: RewriteInput, options: { client?: GeminiClient } = {}): Promise<{ narration: string; searchQueries: string[] }> {
  const { value } = await generateGeminiJson({
    task: "Scene rewrite",
    systemInstruction:
      "You edit scripts for faceless YouTube videos that are shown only with real video clips from stock and public archive libraries.",
    prompt: [
      `Video topic: ${input.topic}`,
      `Narration language: ${input.language}`,
      `This beat's narration: ${input.narration}`,
      `No video clip could be found for it (searched: ${input.tried.join("; ")}).`,
      "Reword the beat so it says the same thing and still fits the story, but describes something common enough that stock footage of it exists (a place, people, objects, nature, a city, an everyday action). Keep facts accurate and the length similar. Then give the searches for that shot.",
    ].join("\n"),
    responseJsonSchema: sanitizeSchema(z.toJSONSchema(NarrationSchema)),
    parse: (text) => NarrationSchema.parse(parseJsonText(text)),
    ...options,
  });
  return { narration: value.narration.trim(), searchQueries: value.searchQueries.map((q) => q.trim()).filter(Boolean) };
}
