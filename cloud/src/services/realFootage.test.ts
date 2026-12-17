import { describe, expect, it, vi } from "vitest";
import { thumbnailPlan, renderExtras } from "./renderJob";
import { firstFreeSlotPerDay, localDay } from "./schedule";
import { GEMINI_RESPONSE_SCHEMA, parseScriptResponse, planScenes } from "./scriptGenerator";
import { buildYouTubeMetadata, libraryCredits } from "./youtube";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

describe("library credits", () => {
  it("shares one line for mention-only libraries and lists the ones that need attribution", () => {
    const lines = libraryCredits(
      [
        { clipCredit: "Video by A on Pexels (https://pexels.com/1)" },
        { clipCredit: "Video by B on Pixabay (https://pixabay.com/2)" },
        { clipCredit: '"Launch" courtesy of NASA (public domain, https://images.nasa.gov/x)', sfxCredit: 'Sound "siren" by fx on Freesound (CC BY) https://freesound.org/s/1/' },
        { clipCredit: "Video by A on Pexels (https://pexels.com/1)", clipHasAudio: true, sfxCredit: "unused" },
      ],
      'Music "Dark" from Coverr (https://coverr.co)',
    );
    expect(lines).toEqual([
      "Credits",
      "Stock footage: Pexels, Pixabay.",
      '"Launch" courtesy of NASA (public domain, https://images.nasa.gov/x)',
      'Sound "siren" by fx on Freesound (CC BY) https://freesound.org/s/1/',
      'Music "Dark" from Coverr (https://coverr.co)',
    ]);
  });

  it("puts credits after the description and hashtags, and caps them", () => {
    const meta = buildYouTubeMetadata(
      { topic: "t", title: "T", description: "Story.", tags: [], privacy: "PUBLIC", format: "SHORT", script: null, scheduledFor: null },
      [{ sceneIndex: 0, durationSeconds: 3, clipCredit: "Video by A on Pexels (x)" }],
      { language: "en" },
    );
    expect(meta.snippet.description).toBe("Story.\n\n#Shorts\n\nCredits\nStock footage: Pexels.");
    const many = Array.from({ length: 200 }, (_, i) => ({ clipCredit: `"Film ${i}" by someone, CC BY, via Internet Archive (https://archive.org/details/${i})` }));
    expect(libraryCredits(many).join("\n").length).toBeLessThanOrEqual(1500 + 10);
  });
});

describe("one video a day", () => {
  const channel = { id: "c1", name: "Ch", isActive: true, postingCron: "0 9,18 * * *", postingTimezone: "Asia/Karachi" };
  const now = new Date("2026-12-17T00:00:00Z");
  it("skips a day that already has its video", () => {
    const taken = [new Date("2026-12-17T04:00:00Z")]; // 9:00 in Karachi
    expect(firstFreeSlotPerDay(channel, taken, 1, now)).toEqual(new Date("2026-12-18T04:00:00Z"));
    expect(firstFreeSlotPerDay(channel, taken, 2, now)).toEqual(new Date("2026-12-17T13:00:00Z"));
    expect(localDay(new Date("2026-12-17T20:00:00Z"), "Asia/Karachi")).toBe("2026-12-18");
  });
});

describe("render job extras", () => {
  it("passes the plan's edit, pop-up and emphasis, and the clip's own sound instead of an effect", () => {
    const plan = { edit: "zoom_in", onScreenText: "1987", emphasis: ["police"] };
    expect(renderExtras({ plan, clipHasAudio: true, sfxUrl: "https://sfx", videoClipUrl: "https://v" })).toEqual({
      clipAudio: true,
      clipStartSeconds: null,
      sfxUrl: null,
      edit: "zoom_in",
      onScreenText: "1987",
      emphasis: ["police"],
    });
    expect(renderExtras({ plan: null, clipHasAudio: false, sfxUrl: "https://sfx", videoClipUrl: "https://v" })).toMatchObject({ clipAudio: false, sfxUrl: "https://sfx" });
  });

  it("takes the thumbnail scene and words from the script, else the hook and the title", () => {
    expect(thumbnailPlan({ thumbnailText: "THE LAST CHASE", thumbnailScene: 3 }, "x", 6)).toEqual({ sceneIndex: 3, text: "THE LAST CHASE" });
    expect(thumbnailPlan({ thumbnailScene: 9 }, "The night Miami stopped", 6)).toEqual({ sceneIndex: 0, text: "The night Miami stopped" });
  });
});

describe("shot plans in the script", () => {
  const beat = (n: string) => ({ narration: n, imagePrompt: "p", stockQuery: "q", visualMode: "find", searchQueries: ["police car night"], sound: "police siren", speaker: "main", edit: "zoom_in", onScreenText: "", emphasis: ["police"] });
  it("makes Gemini plan every shot", () => {
    const hook = (GEMINI_RESPONSE_SCHEMA as { properties: { hook: { required: string[] } } }).properties.hook;
    expect(hook.required).toEqual(expect.arrayContaining(["visualMode", "searchQueries", "sound", "speaker", "edit", "onScreenText", "emphasis"]));
  });
  it("carries each beat's plan onto its scene, dropping empty fields", () => {
    const script = parseScriptResponse(JSON.stringify({ title: "T", description: "D", tags: ["a"], hook: beat("Hook"), sections: [{ heading: "H", ...beat("One") }], cta: beat("Sub") }));
    expect(planScenes(script)[0].plan).toEqual({ visualMode: "find", searchQueries: ["police car night"], sound: "police siren", speaker: "main", edit: "zoom_in", emphasis: ["police"] });
  });
  it("still reads scripts written before shot plans", () => {
    const old = { narration: "n", imagePrompt: "p", stockQuery: "q" };
    const script = parseScriptResponse(JSON.stringify({ title: "T", description: "D", tags: [], hook: old, sections: [{ heading: "H", ...old }], cta: old }));
    expect(planScenes(script)[1].plan).toEqual({});
  });
});
