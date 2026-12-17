import { describe, expect, it } from "vitest";
import { FPS, SCENE_TAIL_SECONDS, dimensionsFor, paginateCaptions, sceneFrames, sceneSlots, totalFrames } from "./timeline";

const w = (word: string, startMs: number, endMs: number) => ({ word, startMs, endMs });

describe("timeline", () => {
  it("adds a short tail to every scene and rounds up to whole frames", () => {
    expect(sceneFrames(2)).toBe(Math.ceil((2 + SCENE_TAIL_SECONDS) * FPS));
    expect(totalFrames([{ durationSeconds: 2 }, { durationSeconds: 1.01 }])).toBe(sceneFrames(2) + sceneFrames(1.01));
    expect(totalFrames([])).toBe(1);
  });

  it("lays scenes end to end", () => {
    const slots = sceneSlots([{ durationSeconds: 2 }, { durationSeconds: 1 }, { durationSeconds: 3 }]);
    expect(slots.map((s) => s.from)).toEqual([0, sceneFrames(2), sceneFrames(2) + sceneFrames(1)]);
    expect(slots.at(-1)!.from + slots.at(-1)!.durationInFrames).toBe(totalFrames([{ durationSeconds: 2 }, { durationSeconds: 1 }, { durationSeconds: 3 }]));
  });

  it("maps formats to 1080p canvases", () => {
    expect(dimensionsFor("SHORT")).toEqual({ width: 1080, height: 1920 });
    expect(dimensionsFor("LONG_FORM")).toEqual({ width: 1920, height: 1080 });
  });
});

describe("paginateCaptions", () => {
  it("splits on word count, sentence ends and pauses", () => {
    const words = [
      w("One", 0, 200),
      w("two", 250, 400),
      w("three", 450, 600),
      w("four.", 650, 800), // sentence end
      w("Five", 850, 1000),
      w("six", 2000, 2200), // 1s pause before
    ];
    const pages = paginateCaptions(words, 3).map((p) => p.words.map((x) => x.word).join(" "));
    expect(pages).toEqual(["One two three", "four.", "Five", "six"]);
  });

  it("lingers briefly after a page but never overlaps the next one", () => {
    const pages = paginateCaptions([w("a", 0, 100), w("b.", 150, 300), w("c", 400, 500), w("d", 3000, 3100)], 2);
    expect(pages[0].endMs).toBe(400); // clipped at the next page's start
    expect(pages[1].endMs).toBe(900); // 400ms linger before a long pause
    expect(pages.at(-1)!.endMs).toBe(3500);
  });
});

describe("channel branding", () => {
  it("adds the intro and outro to the length only when the channel is branded", async () => {
    const { INTRO_FRAMES, OUTRO_FRAMES, totalFrames } = await import("./timeline");
    const scenes = [{ durationSeconds: 2 }];
    expect(totalFrames(scenes, { name: "K", color: "#fff", avatarSrc: null, cta: "x" }) - totalFrames(scenes)).toBe(INTRO_FRAMES + OUTRO_FRAMES);
  });
});

describe("sound mix and edits", () => {
  it("ducks the music while the voice speaks and brings it up in pauses, with ramps", async () => {
    const { duckingCurve, MIX } = await import("./timeline");
    const scenes = [{ durationSeconds: 4, words: [{ word: "hi", startMs: 1000, endMs: 2000 }] }];
    const curve = duckingCurve(scenes, 0, 120);
    expect(curve).toHaveLength(120);
    expect(curve[0]).toBeCloseTo(MIX.musicAlone);
    expect(curve[45]).toBeCloseTo(MIX.musicUnderVoice);
    expect(curve[110]).toBeCloseTo(MIX.musicAlone);
    // No jumps: neighbouring frames differ by a small step only.
    for (let f = 1; f < curve.length; f++) expect(Math.abs(curve[f] - curve[f - 1])).toBeLessThan(0.02);
  });

  it("highlights emphasized words whatever their case or punctuation", async () => {
    const { isEmphasized, playbackRateFor } = await import("./timeline");
    expect(isEmphasized("Police,", ["police"])).toBe(true);
    expect(isEmphasized("car", ["police"])).toBe(false);
    expect(isEmphasized("x", undefined)).toBe(false);
    expect(playbackRateFor("slow_motion")).toBeLessThan(1);
    expect(playbackRateFor("speed_up")).toBeGreaterThan(1);
    expect(playbackRateFor(null)).toBe(1);
  });
});
