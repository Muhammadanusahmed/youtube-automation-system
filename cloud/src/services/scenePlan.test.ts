import { describe, expect, it } from "vitest";
import { mayGenerate } from "./aiClipBudget";
import { mergePlan, readPlan, sceneQueries } from "./scenePlan";

describe("scene plans", () => {
  it("reads any stored value, keeping only known fields", () => {
    expect(readPlan(null)).toEqual({});
    expect(readPlan({ visualMode: "nope" })).toEqual({});
    expect(readPlan({ visualMode: "generate", sound: "siren" })).toEqual({ visualMode: "generate", sound: "siren" });
    expect(mergePlan({ sound: "siren" }, { soundChecked: true })).toEqual({ sound: "siren", soundChecked: true });
  });

  it("searches the plan's visible-thing phrases before the narration's first words", () => {
    const queries = sceneQueries(
      { plan: { searchQueries: ["police car night", "Police car night!"] }, stockQuery: "police chase", narrationText: "In 1987 the police were...", visualPrompt: null },
      "Famous chases",
    );
    expect(queries).toEqual(["police car night", "police chase", "In 1987 the police", "Famous chases"]);
    expect(sceneQueries({ plan: null, stockQuery: null, narrationText: "x", visualPrompt: null }, "t", "typed one")).toEqual(["typed one"]);
  });
});

describe("daily paid-clip limit", () => {
  it("stops at the daily limit", () => {
    expect(mayGenerate({ limit: 6, usedToday: 6, usedByVideo: 0, videosInProduction: 1 })).toBe(false);
    expect(mayGenerate({ limit: 0, usedToday: 0, usedByVideo: 0, videosInProduction: 1 })).toBe(false);
  });
  it("gives each video in production its share, so later videos aren't left without", () => {
    expect(mayGenerate({ limit: 6, usedToday: 2, usedByVideo: 2, videosInProduction: 3 })).toBe(false);
    expect(mayGenerate({ limit: 6, usedToday: 2, usedByVideo: 1, videosInProduction: 3 })).toBe(true);
    expect(mayGenerate({ limit: 2, usedToday: 0, usedByVideo: 0, videosInProduction: 5 })).toBe(true);
    expect(mayGenerate({ limit: 2, usedToday: 1, usedByVideo: 1, videosInProduction: 5 })).toBe(false);
  });
});
