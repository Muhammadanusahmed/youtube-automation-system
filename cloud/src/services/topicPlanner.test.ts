import { describe, expect, it, vi } from "vitest";
import type { GeminiClient } from "./gemini";
import { buildTopicPrompt, parseTopic, parseTopicChoice, proposeTopic } from "./topicPlanner";

const REQUEST = { niche: "Personal finance", format: "SHORT" as const, recentTopics: ["Why salaries vanish by the 10th"] };

describe("topic planner", () => {
  it("tells Gemini what has already been covered", () => {
    const { system, prompt } = buildTopicPrompt({ ...REQUEST, targetAudience: "young professionals", channelPrompt: "Friendly, no jargon" });
    expect(system).toContain("Personal finance");
    expect(system).toContain("Friendly, no jargon");
    expect(prompt).toContain("- Why salaries vanish by the 10th");
    expect(prompt).toContain("under 60 seconds");
  });

  it("rejects a repeat of a recent topic, ignoring case and punctuation", () => {
    expect(() => parseTopic(JSON.stringify({ topic: "why salaries VANISH by the 10th!", angle: "x" }), REQUEST.recentTopics)).toThrow(/repeated/);
    expect(parseTopic(JSON.stringify({ topic: "  Credit card   grace periods ", angle: "x" }), REQUEST.recentTopics)).toBe("Credit card grace periods");
  });

  it("retries when Gemini repeats itself", async () => {
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify({ topic: "Why salaries vanish by the 10th", angle: "a" }) })
      .mockResolvedValueOnce({ text: JSON.stringify({ topic: "The 50-30-20 budget in 30 seconds", angle: "a" }) });
    const client = { models: { generateContent } } as unknown as GeminiClient;
    await expect(proposeTopic(REQUEST, { client, models: ["m"], retryDelayMs: 0 })).resolves.toEqual({ topic: "The 50-30-20 budget in 30 seconds", model: "m", footage: [] });
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it("gives a game channel its gameplay menu and today's date, and reads back which footage shows the topic", () => {
    const footage = [
      { number: 1, title: "GTA 6 Vice City night drive 4K", seconds: 900 },
      { number: 2, title: "GTA 6 police chase gameplay", seconds: 600 },
    ];
    const { prompt, system } = buildTopicPrompt({ ...REQUEST, niche: "GTA 6", footage, today: "2027-01-01" });
    expect(prompt).toContain('1. "GTA 6 Vice City night drive 4K" (15 min)');
    expect(`${system}\n${prompt}`).toContain("Today is 2027-01-01");
    const text = JSON.stringify({ topic: "GTA 6 cops react to this in seconds", angle: "a", footage: [2, 2, 9, 1] });
    expect(parseTopicChoice(text, [], { footageCount: 2 })).toEqual({ topic: "GTA 6 cops react to this in seconds", footage: [2, 1] });
    expect(() => parseTopicChoice(JSON.stringify({ topic: "GTA 6 cops react to this", angle: "a" }), [], { footageCount: 2 })).toThrow(/which gameplay/);
    expect(parseTopicChoice(JSON.stringify({ topic: "GTA 6 cops react to this", angle: "a" }), []).footage).toEqual([]);
  });

  it("builds the video around a viewer's comment request", () => {
    const { prompt } = buildTopicPrompt({ ...REQUEST, viewerRequest: "GTA 6 map size" });
    expect(prompt).toContain('A viewer asked for this video in the comments: "GTA 6 map size"');
  });
});
