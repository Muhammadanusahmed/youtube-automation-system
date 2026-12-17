import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ scene: { findUnique: vi.fn(), update: vi.fn() }, videoProject: { findUnique: vi.fn(), update: vi.fn() }, channel: { update: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const storage = vi.hoisted(() => ({ uploadObject: vi.fn(async (path: string) => `https://store/${path}`) }));
vi.mock("@/lib/storage", () => storage);

import type { GeminiClient } from "./gemini";
import { freesoundLicenseOk, musicForProject, saveSoundSettings, soundForScene } from "./sound";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** A fake Gemini answering each call in turn. */
function gemini(...answers: unknown[]): GeminiClient {
  return { models: { generateContent: vi.fn(async () => ({ text: JSON.stringify(answers.length > 1 ? answers.shift() : answers[0]) })) } } as unknown as GeminiClient;
}

const scene = { id: "s1", sceneIndex: 2, narrationText: "The police raced through the night", imageUrl: "https://img/1.jpg", videoClipUrl: "https://v/1.mp4", clipHasAudio: false, plan: { sound: "police siren" }, project: { id: "p1", channel: { soundEffects: true } } };
const hit = (id: number, license = "http://creativecommons.org/publicdomain/zero/1.0/") => ({ id, name: `siren ${id}`, username: "fx", license, duration: 6, url: `https://freesound.org/s/${id}/`, previews: { "preview-hq-mp3": `https://cdn.freesound.org/${id}.mp3` } });

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
  db.scene.findUnique.mockResolvedValue(scene);
  db.scene.update.mockResolvedValue({});
});

describe("Freesound licenses", () => {
  it("allows CC0 and CC BY only", () => {
    expect(freesoundLicenseOk("http://creativecommons.org/publicdomain/zero/1.0/")).toBe(true);
    expect(freesoundLicenseOk("https://creativecommons.org/licenses/by/4.0/")).toBe(true);
    expect(freesoundLicenseOk("http://creativecommons.org/licenses/by-nc/3.0/")).toBe(false);
    expect(freesoundLicenseOk("http://creativecommons.org/licenses/sampling+/1.0/")).toBe(false);
  });
});

describe("scene sound", () => {
  it("keeps the clip's own sound when it fits", async () => {
    db.scene.findUnique.mockResolvedValue({ ...scene, clipHasAudio: true });
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async () => new Response(new Uint8Array(5000), { headers: { "content-type": "video/mp4" } })));
    const r = await soundForScene("s1", { client: gemini({ usefulOwnSound: true, soundSource: "police siren" }) });
    expect(r).toEqual({ sceneIndex: 2, ownSound: true, effect: null });
    expect(db.scene.update.mock.calls[0][0].data).toMatchObject({ clipHasAudio: true, sfxUrl: null, plan: { soundChecked: true } });
  });

  it("uses only an effect Gemini heard as the thing on screen", async () => {
    vi.stubEnv("FREESOUND_API_KEY", "fs");
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchFn>(async (url) => (url.includes("apiv2") ? json({ results: [hit(1), hit(2, "http://creativecommons.org/licenses/by-nc/3.0/"), hit(3)] }) : new Response(new Uint8Array(4000), { headers: { "content-type": url.endsWith(".mp3") ? "audio/mpeg" : "image/jpeg" } }))),
    );
    const client = gemini({ usefulOwnSound: false, soundSource: "police car siren" }, { match: false, confidence: 90 }, { match: true, confidence: 85 });
    const r = await soundForScene("s1", { client });
    expect(r).toEqual({ sceneIndex: 2, ownSound: false, effect: "police car siren" });
    const data = db.scene.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ clipHasAudio: false, sfxUrl: expect.stringContaining("projects/p1/scenes/s1/sfx-"), sfxLabel: "police car siren", sfxCredit: expect.stringContaining("siren 3") });
  });

  it("adds no effect when nothing matches: a wrong sound is worse than none", async () => {
    vi.stubEnv("FREESOUND_API_KEY", "fs");
    vi.stubGlobal("fetch", vi.fn<FetchFn>(async (url) => (url.includes("apiv2") ? json({ results: [hit(1)] }) : new Response(new Uint8Array(4000), { headers: { "content-type": "audio/mpeg" } }))));
    const r = await soundForScene("s1", { client: gemini({ usefulOwnSound: false, soundSource: "sports car engine" }, { match: false, confidence: 95 }) });
    expect(r.effect).toBeNull();
    expect(db.scene.update.mock.calls[0][0].data).toMatchObject({ sfxUrl: null, plan: { soundChecked: true } });
  });
});

describe("music and settings", () => {
  it("picks music for the script's mood and remembers when there is none", async () => {
    db.videoProject.findUnique.mockResolvedValue({ id: "p1", script: { musicMood: "dark suspense" }, topic: "t" });
    vi.stubEnv("FREESOUND_API_KEY", "fs");
    const fetchMock = vi.fn<FetchFn>(async () => json({ results: [hit(7)] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await musicForProject("p1", () => 0)).toBe("https://cdn.freesound.org/7.mp3");
    expect(fetchMock.mock.calls[0][0]).toContain("dark+suspense+music");
    vi.stubEnv("FREESOUND_API_KEY", "");
    expect(await musicForProject("p1")).toBeNull();
    expect(db.videoProject.update.mock.calls.at(-1)![0].data).toEqual({ musicUrl: "", musicCredit: null });
  });

  it("needs a real second voice when two voices are on", async () => {
    await expect(saveSoundSettings("c1", { multiVoice: true, secondVoice: null, soundEffects: true, backgroundMusic: true })).rejects.toThrow(/second voice/);
    await expect(saveSoundSettings("c1", { multiVoice: true, secondVoice: "nonsense", soundEffects: true, backgroundMusic: true })).rejects.toThrow(/not a voice/);
    await saveSoundSettings("c1", { multiVoice: true, secondVoice: "en-US-GuyNeural", soundEffects: false, backgroundMusic: true });
    expect(db.channel.update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { multiVoice: true, secondVoice: "en-US-GuyNeural", soundEffects: false, backgroundMusic: true } });
  });
});
