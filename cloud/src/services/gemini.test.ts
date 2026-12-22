import { describe, expect, it, vi } from "vitest";
import { generateGeminiJson, simplifySchema } from "./gemini";

const tooComplex = Object.assign(new Error('{"error":{"code":400,"message":"The specified schema produces a constraint that has too many states for serving.","status":"INVALID_ARGUMENT"}}'), { status: 400 });
const SCHEMA = {
  type: "object",
  properties: { description: { type: "string", description: "kept as a property" }, items: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", enum: ["a", "b"] } } },
  required: ["description", "items"],
  additionalProperties: false,
};
const request = (generateContent: ReturnType<typeof vi.fn>) => ({
  task: "Script generation",
  systemInstruction: "s",
  prompt: "p",
  responseJsonSchema: SCHEMA,
  parse: (text: string | undefined) => JSON.parse(text ?? ""),
  client: { models: { generateContent } } as never,
  models: ["m1"],
  retryDelayMs: 0,
});

describe("simplifySchema", () => {
  it("drops limits and descriptions but keeps property names and enums", () => {
    expect(simplifySchema(SCHEMA)).toEqual({
      type: "object",
      properties: { description: { type: "string" }, items: { type: "array", items: { type: "string", enum: ["a", "b"] } } },
      required: ["description", "items"],
    });
  });
});

describe("generateGeminiJson", () => {
  it("retries a schema Gemini finds too complex with a plainer one, then with the schema in the prompt", async () => {
    const generateContent = vi.fn().mockRejectedValueOnce(tooComplex).mockRejectedValueOnce(tooComplex).mockResolvedValueOnce({ text: '{"ok":true}' });
    await expect(generateGeminiJson(request(generateContent))).resolves.toEqual({ model: "m1", value: { ok: true } });
    const configs = generateContent.mock.calls.map((c) => c[0].config.responseJsonSchema);
    expect(configs[0]).toBe(SCHEMA);
    expect(configs[1]).toEqual(simplifySchema(SCHEMA));
    expect(configs[2]).toBeUndefined();
    expect(generateContent.mock.calls[2][0].contents).toContain("matching this JSON schema");
  });

  it("gives up at once on a bad API key", async () => {
    const badKey = Object.assign(new Error("API key not valid. Please pass a valid API key."), { status: 400 });
    const generateContent = vi.fn().mockRejectedValue(badKey);
    await expect(generateGeminiJson(request(generateContent))).rejects.toThrow(/rejected the request \(400\): API key not valid/);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("still reports a 400 that no request shape fixes", async () => {
    const generateContent = vi.fn().mockRejectedValue(tooComplex);
    await expect(generateGeminiJson(request(generateContent))).rejects.toThrow(/too many states/);
    expect(generateContent).toHaveBeenCalledTimes(3);
  });
});
