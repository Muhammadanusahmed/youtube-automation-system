import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveLength, bytesHaveAudioTrack, findSceneClip, freeLicense, nasaClips, pexelsClips, scoreClip, wikimediaClips, type StockClip } from "./stockLibrary";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const pexelsVideo = (id: number, duration = 10) => ({
  id,
  duration,
  url: `https://www.pexels.com/video/${id}/`,
  image: `https://images.pexels.com/${id}.jpg`,
  user: { name: `User ${id}` },
  video_files: [{ id, quality: "hd", file_type: "video/mp4", width: 1080, height: 1920, link: `https://videos.pexels.com/${id}.mp4` }],
});

describe("library sources", () => {
  it("returns every Pexels result as a candidate with a stable key and a credit", async () => {
    vi.stubEnv("PEXELS_API_KEY", "px");
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async () => json({ videos: [pexelsVideo(1), pexelsVideo(2)] })));
    const clips = await pexelsClips("police car night", "portrait");
    expect(clips.map((c) => c.key)).toEqual(["pexels:1", "pexels:2"]);
    expect(clips[0]).toMatchObject({ url: "https://videos.pexels.com/1.mp4", credit: expect.stringContaining("User 1 on Pexels"), rank: 0 });
  });

  it("keeps only freely licensed Wikimedia videos", async () => {
    const page = (title: string, license: string, mime = "video/webm") => ({
      title: `File:${title}.webm`,
      index: 1,
      imageinfo: [{ url: `https://upload.wikimedia.org/${title}.webm`, descriptionurl: `https://commons.wikimedia.org/wiki/File:${title}.webm`, mime, width: 1920, height: 1080, duration: 20, extmetadata: { LicenseShortName: { value: license }, Artist: { value: "<a>Jane</a>" } } }],
    });
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async () => json({ query: { pages: { a: page("Police car", "CC BY-SA 4.0"), b: page("Police nc", "CC BY-NC 2.0"), c: page("Police pic", "CC0", "image/jpeg") } } })));
    const clips = await wikimediaClips("police car");
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ key: "wikimedia:File:Police car.webm", credit: expect.stringContaining("by Jane, CC BY-SA 4.0") });
  });

  it("finds a NASA clip's file only when it is picked", async () => {
    const fetchMock = vi.fn<FetchFn>(async (url) =>
      url.includes("search") ? json({ collection: { items: [{ href: "https://images-assets.nasa.gov/video/x/collection.json", data: [{ nasa_id: "x", title: "Rocket launch" }] }] } }) : json(["http://images-assets.nasa.gov/video/x/x~orig.mp4", "http://images-assets.nasa.gov/video/x/x~medium.mp4"]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const [clip] = await nasaClips("rocket launch");
    expect(clip.url).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await clip.resolve!()).toEqual({ url: "https://images-assets.nasa.gov/video/x/x~medium.mp4" });
  });

  it("knows which licenses a monetized channel may use", () => {
    expect(freeLicense("CC BY 4.0")).toBe(true);
    expect(freeLicense("Public domain")).toBe(true);
    expect(freeLicense("http://creativecommons.org/publicdomain/mark/1.0/")).toBe(true);
    expect(freeLicense("CC BY-NC-SA 3.0")).toBe(false);
    expect(freeLicense("CC BY-ND 4.0")).toBe(false);
    expect(freeLicense("All rights reserved")).toBe(false);
  });

  it("reads archive lengths", () => {
    expect(archiveLength("125.5")).toBe(125.5);
    expect(archiveLength("1:02:03")).toBe(3723);
    expect(archiveLength(undefined)).toBeNull();
  });
});

describe("sound track detection", () => {
  const box = (handler: string) => Buffer.concat([Buffer.from("....moov....trak"), Buffer.from("\0\0\0\x21hdlr\0\0\0\0\0\0\0\0", "latin1"), Buffer.from(handler), Buffer.alloc(8)]);
  it("finds an MP4 sound handler", () => {
    expect(bytesHaveAudioTrack(Buffer.concat([box("vide"), box("soun")]))).toBe(true);
    expect(bytesHaveAudioTrack(box("vide"))).toBe(false);
    expect(bytesHaveAudioTrack(Buffer.from("no boxes here"))).toBeNull();
  });
  it("reads WebM codec ids", () => {
    expect(bytesHaveAudioTrack(Buffer.from("....V_VP9....A_OPUS"))).toBe(true);
    expect(bytesHaveAudioTrack(Buffer.from("....V_VP9...."))).toBe(false);
  });
});

describe("picking a clip", () => {
  const clip = (key: string, rank: number, extra: Partial<StockClip> = {}): StockClip => ({
    key,
    source: "pexels",
    url: `https://v/${key}.mp4`,
    previewUrl: null,
    width: 1080,
    height: 1920,
    durationSeconds: 10,
    pageUrl: "",
    title: "police car",
    credit: "",
    rank,
    ...extra,
  });

  it("prefers clips that fit the frame, cover the narration and have their own sound", () => {
    const opts = { orientation: "portrait" as const, minDurationSeconds: 8 };
    expect(scoreClip(clip("a", 0, { width: 1920, height: 1080 }), "police", opts)).toBeLessThan(scoreClip(clip("b", 0), "police", opts));
    expect(scoreClip(clip("a", 0, { durationSeconds: 3 }), "police", opts)).toBeLessThan(scoreClip(clip("b", 0), "police", opts));
    expect(scoreClip(clip("a", 0, { hasAudio: true }), "police", opts)).toBeGreaterThan(scoreClip(clip("b", 0), "police", opts));
  });

  it("never returns a banned clip, and doesn't always pick the first result", async () => {
    vi.stubEnv("PEXELS_API_KEY", "px");
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async () => json({ videos: [pexelsVideo(1), pexelsVideo(2), pexelsVideo(3), pexelsVideo(4)] })));
    const banned = new Set(["pexels:1"]);
    const pick = (roll: number) => findSceneClip(["police car"], { orientation: "portrait", banned, random: () => roll, probeAudio: false, sources: ["pexels"] });
    const low = await pick(0);
    const high = await pick(0.99);
    expect(low.clip?.key).toBe("pexels:2");
    expect(high.clip?.key).not.toBe("pexels:2");
    expect([low.clip?.key, high.clip?.key]).not.toContain("pexels:1");
  });

  it("moves to the next phrase when a phrase only has banned clips", async () => {
    vi.stubEnv("PEXELS_API_KEY", "px");
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async (url) => json({ videos: url.includes("siren") ? [pexelsVideo(9)] : [pexelsVideo(1)] })));
    const r = await findSceneClip(["police car", "siren lights"], { orientation: "portrait", banned: new Set(["https://videos.pexels.com/1.mp4"]), probeAudio: false, sources: ["pexels"] });
    expect(r).toMatchObject({ query: "siren lights", clip: { key: "pexels:9" } });
  });

  it("reports source failures so the caller can wait instead of rewriting the scene", async () => {
    vi.stubEnv("PEXELS_API_KEY", "px");
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async () => new Response("", { status: 429 })));
    const r = await findSceneClip(["police car"], { orientation: "portrait", probeAudio: false, sources: ["pexels"] });
    expect(r).toMatchObject({ clip: null, calls: 1 });
    expect(r.errors[0]).toMatch(/pexels: Pexels returned 429/);
  });
});
