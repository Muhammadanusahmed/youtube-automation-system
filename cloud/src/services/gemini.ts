import { GoogleGenAI } from "@google/genai";
import { optionalEnv, requireEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";

/**
 * Structured-JSON calls to Gemini on the free tier, shared by the script writer and the
 * autopilot's topic planner. Each model gets two tries (a malformed answer is retried once),
 * then GEMINI_FALLBACK_MODEL, because free-tier quotas are per model.
 */

export type GeminiClient = { models: Pick<GoogleGenAI["models"], "generateContent"> };

export function geminiModels(): string[] {
  return [...new Set([optionalEnv("GEMINI_MODEL", "gemini-3.7-flash"), optionalEnv("GEMINI_FALLBACK_MODEL", "gemini-3.5-flash-lite")])];
}

/** Gemini's structured output accepts a JSON-Schema subset; drop keywords it may reject. */
const UNSUPPORTED_SCHEMA_KEYS = new Set(["$schema", "minLength", "maxLength", "pattern"]);

/** Keys that make a schema heavier for Gemini without changing its shape; `parse` still checks them. */
const HEAVY_SCHEMA_KEYS = new Set([...UNSUPPORTED_SCHEMA_KEYS, "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "description", "additionalProperties", "format"]);

/** The same schema without limits and descriptions, for when Gemini finds the full one too complex. */
export function simplifySchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(simplifySchema);
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => !HEAVY_SCHEMA_KEYS.has(key))
        .map(([key, value]) => [key, key === "properties" ? Object.fromEntries(Object.entries(value as object).map(([p, v]) => [p, simplifySchema(v)])) : simplifySchema(value)]),
    );
  }
  return node;
}

/** A 400 about the API key itself: no other request shape will help. */
function isKeyError(error: unknown): boolean {
  return /API[ _]?key|API_KEY_INVALID|location is not supported/i.test(errorMessage(error));
}

export function sanitizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchema);
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => !UNSUPPORTED_SCHEMA_KEYS.has(key))
        .map(([key, value]) => [key, sanitizeSchema(value)]),
    );
  }
  return node;
}

/** Strip a markdown fence and parse, with an error message that shows what came back. */
export function parseJsonText(text: string | undefined): unknown {
  if (!text?.trim()) throw new Error("Gemini returned an empty response");
  const json = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(`Gemini returned invalid JSON: ${json.slice(0, 120)}...`);
  }
}

export interface GeminiJsonRequest<T> {
  /** Used in the final error, e.g. "Script generation". */
  task: string;
  systemInstruction: string;
  prompt: string;
  /** Extra parts sent before the prompt, e.g. a YouTube video as `{ fileData: { fileUri, mimeType } }`. */
  parts?: unknown[];
  /** Extra generation config, e.g. `{ mediaResolution }` for video input. */
  config?: Record<string, unknown>;
  responseJsonSchema: unknown;
  /** Validate and shape the raw text; throwing retries the call. */
  parse: (text: string | undefined) => T;
  client?: GeminiClient;
  models?: string[];
  retryDelayMs?: number;
  /** Only these API keys (e.g. the one a file was uploaded with). */
  apiKeys?: string[];
}

function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" ? status : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every Gemini key the studio has: GEMINI_API_KEY plus optional GEMINI_API_KEY_2 … GEMINI_API_KEY_5.
 * Each free key has its own daily quota, so when one is spent (429) the next one is used.
 */
export function geminiApiKeys(env: Record<string, string | undefined> = process.env): string[] {
  const keys = [env.GEMINI_API_KEY, env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3, env.GEMINI_API_KEY_4, env.GEMINI_API_KEY_5]
    .map((k) => k?.trim())
    .filter((k): k is string => Boolean(k));
  return [...new Set(keys)];
}

export async function generateGeminiJson<T>(request: GeminiJsonRequest<T>): Promise<{ model: string; value: T }> {
  const keys = request.client ? [null] : (request.apiKeys ?? geminiApiKeys());
  if (!keys.length) requireEnv("GEMINI_API_KEY");
  const models = [...new Set(request.models ?? geminiModels())];
  const retryDelayMs = request.retryDelayMs ?? 1500;
  const failures: string[] = [];

  // Gemini answers 400 when a response schema is too big or complex for it ("too many states").
  // Then the request is tried again with a plainer schema, and finally with the schema written into
  // the prompt instead: the answer is still validated by `parse`.
  const schemas: Array<{ schema: unknown; prompt: string }> = [
    { schema: request.responseJsonSchema, prompt: request.prompt },
    { schema: simplifySchema(request.responseJsonSchema), prompt: request.prompt },
    { schema: undefined, prompt: `${request.prompt}\n\nAnswer with JSON only, matching this JSON schema:\n${JSON.stringify(simplifySchema(request.responseJsonSchema))}` },
  ];
  let shape = 0;

  for (const [k, key] of keys.entries()) {
    const client = request.client ?? new GoogleGenAI({ apiKey: key! });
    let quotaOnly = true;
    for (const model of models) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const { schema, prompt } = schemas[shape];
        try {
          const response = await client.models.generateContent({
            model,
            contents: request.parts?.length ? ([{ role: "user", parts: [...request.parts, { text: prompt }] }] as never) : prompt,
            config: {
              ...request.config,
              systemInstruction: request.systemInstruction,
              responseMimeType: "application/json",
              ...(schema === undefined ? {} : { responseJsonSchema: schema }),
            },
          });
          return { model, value: request.parse(response.text) };
        } catch (error) {
          const status = httpStatusOf(error);
          failures.push(`${keys.length > 1 ? `key ${k + 1} ` : ""}${model} (attempt ${attempt}): ${errorMessage(error)}`);
          if (status === 400 && shape < schemas.length - 1 && !isKeyError(error)) {
            shape++;
            attempt--; // the same model again, with the plainer request
            continue;
          }
          if (status === 400 || status === 401 || status === 403) {
            // Bad key, disabled API or malformed request: retrying or switching models won't help.
            throw new PipelineError("PROVIDER", `Gemini rejected the request (${status}): ${errorMessage(error)}`, { cause: error });
          }
          if (status !== 429) quotaOnly = false;
          if (status === 429 || status === 404) break; // quota exhausted or model retired: next model
          if (attempt < 2) await sleep(retryDelayMs * attempt);
        }
      }
    }
    // Only a spent quota is worth another key; other failures would fail the same way.
    if (!quotaOnly) break;
  }
  throw new PipelineError("PROVIDER", `${request.task} failed on every Gemini model:\n${failures.join("\n")}`);
}

/**
 * Upload a large file (a rendered video) to the Gemini Files API with the first key, and wait
 * until Gemini has processed it. Returns what generateGeminiJson needs to use it; call `remove`
 * when done (files also expire on their own after 48 hours).
 */
export async function uploadGeminiFile(
  bytes: Uint8Array,
  mimeType: string,
  options: { timeoutMs?: number } = {},
): Promise<{ part: unknown; apiKey: string; remove: () => Promise<void> }> {
  const apiKey = geminiApiKeys()[0] ?? requireEnv("GEMINI_API_KEY");
  const ai = new GoogleGenAI({ apiKey });
  let file = await ai.files.upload({ file: new Blob([new Uint8Array(bytes)], { type: mimeType }), config: { mimeType } });
  const deadline = Date.now() + (options.timeoutMs ?? 180_000);
  while (file.state === "PROCESSING" && Date.now() < deadline) {
    await sleep(4000);
    file = await ai.files.get({ name: file.name! });
  }
  if (file.state !== "ACTIVE" || !file.uri) throw new PipelineError("PROVIDER", `Gemini could not process the file (${file.state ?? "unknown state"}).`);
  return {
    part: { fileData: { fileUri: file.uri, mimeType } },
    apiKey,
    remove: async () => {
      await ai.files.delete({ name: file.name! }).catch(() => {});
    },
  };
}
