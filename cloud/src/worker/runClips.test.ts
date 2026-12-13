import { describe, expect, it } from "vitest";
import { audioFilter, buildAss, headlineText, reframeFilter } from "./runClips";

describe("reframeFilter", () => {
  it("crops a 9:16 window around the subject of a landscape video", () => {
    expect(reframeFilter("crop", { width: 1920, height: 1080 }, 0.5, undefined)).toBe("[0:v]crop=606:1080:657:0,scale=1080:1920,setsar=1[v]");
    expect(reframeFilter("crop", { width: 1920, height: 1080 }, 0, undefined)).toContain("crop=606:1080:0:0");
    expect(reframeFilter("crop", { width: 1920, height: 1080 }, 1, undefined)).toContain("crop=606:1080:1314:0");
  });

  it("fits the whole frame on a blurred background", () => {
    expect(reframeFilter("fit", { width: 1920, height: 1080 }, 0.5, "/tmp/a.ass")).toMatch(/boxblur.*overlay.*ass='\/tmp\/a\.ass'\[v\]$/);
  });

  it("pads an already-vertical source instead of cropping it", () => {
    expect(reframeFilter("crop", { width: 720, height: 1280 }, 0.5, undefined)).toContain("pad=1080:1920");
  });
});

it("buildAss times captions from the clip start and strips override braces", () => {
  const ass = buildAss([{ start: 101, end: 102.5, text: "hi {there}" }, { start: 50, end: 60, text: "outside" }], 100, 110);
  expect(ass).toContain("Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,HI THERE");
  expect(ass).not.toContain("OUTSIDE");
});

it("buildAss adds the headline across the top for the whole clip", () => {
  const ass = buildAss([], 100, 130, "Lucia's escape is insane");
  expect(ass).toContain("Style: Headline");
  expect(ass).toContain("Dialogue: 1,0:00:00.00,0:00:30.00,Headline,,0,0,0,,LUCIA'S ESCAPE IS INSANE");
});

it("headlineText trims, strips ASS braces and shortens long hooks", () => {
  expect(headlineText(undefined)).toBeNull();
  expect(headlineText("  {\\b1}Wait  for it ")).toBe("b1Wait for it");
  expect(headlineText("x".repeat(100))).toHaveLength(70);
});

describe("audioFilter", () => {
  it("is null without an intro voice", () => {
    expect(audioFilter({ hasSourceAudio: true, introSeconds: null, clipSeconds: 30 })).toBeNull();
  });
  it("ducks the source under the voice, then restores it", () => {
    const f = audioFilter({ hasSourceAudio: true, introSeconds: 3, clipSeconds: 30 })!;
    expect(f).toContain("[1:a]adelay=200|200");
    expect(f).toContain("volume='if(lt(t,3.40),0.25,1)'");
    expect(f).toMatch(/amix=inputs=2:duration=first:normalize=0\[a\]$/);
  });
  it("uses the voice alone, padded to the clip, when the source is silent", () => {
    expect(audioFilter({ hasSourceAudio: false, introSeconds: 3, clipSeconds: 20 })).toContain("apad,atrim=0:20.00[a]");
  });
});
