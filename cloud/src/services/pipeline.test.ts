import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  videoProject: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  scene: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
}));
const dispatchRenderWorkflow = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./renderDispatcher", () => ({ dispatchRenderWorkflow }));
const visuals = vi.hoisted(() => ({ generatePollinationsImage: vi.fn(), findStockVisual: vi.fn() }));
vi.mock("./visualFetcher", async (importOriginal) => ({ ...(await importOriginal<object>()), ...visuals }));
const library = vi.hoisted(() => ({ findSceneClip: vi.fn() }));
vi.mock("./stockLibrary", () => library);
const history = vi.hoisted(() => ({ bannedClips: vi.fn(), recordClipUse: vi.fn() }));
vi.mock("./clipHistory", () => history);
const rewrite = vi.hoisted(() => ({ rewriteSearchQueries: vi.fn(), rewriteNarration: vi.fn() }));
vi.mock("./sceneRewrite", () => rewrite);
const flow = vi.hoisted(() => ({ flowWorkerStatus: vi.fn() }));
vi.mock("./flowWorker", async (importOriginal) => ({ ...(await importOriginal<object>()), ...flow }));
const budget = vi.hoisted(() => ({ aiClipAllowed: vi.fn() }));
vi.mock("./aiClipBudget", () => budget);

import { PipelineError } from "@/lib/errors";
import { assetStatusFor, dispatchCloudRender, generateProjectAssets, regenerateSceneAudio, regenerateSceneVisual, sceneNeedsFill } from "./pipeline";

interface FakeScene {
  id: string;
  sceneIndex: number;
  locked: boolean;
  voiceAudioUrl: string | null;
  imageUrl: string | null;
  videoClipUrl: string | null;
  durationSeconds: number;
}

const complete = (sceneIndex: number): FakeScene => ({
  id: `scene_${sceneIndex}`,
  sceneIndex,
  locked: false,
  voiceAudioUrl: "https://cdn/voice.mp3",
  imageUrl: "https://cdn/img.jpg",
  videoClipUrl: null,
  durationSeconds: 4.2,
});

beforeEach(() => {
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
  dispatchRenderWorkflow.mockReset();
});

describe("assetStatusFor", () => {
  it("is ASSETS_READY only when every scene has audio, a visual and a duration", () => {
    expect(assetStatusFor([complete(0), complete(1)])).toBe("ASSETS_READY");
    expect(assetStatusFor([complete(0), { ...complete(1), voiceAudioUrl: null }])).toBe("SCRIPTED");
    expect(assetStatusFor([{ ...complete(0), imageUrl: null, videoClipUrl: "https://cdn/clip.mp4" }])).toBe("ASSETS_READY");
    expect(assetStatusFor([{ ...complete(0), durationSeconds: 0 }])).toBe("SCRIPTED");
    expect(assetStatusFor([])).toBe("SCRIPTED");
  });
});

describe("dispatchCloudRender", () => {
  const project = (status: string, scenes = [complete(0), complete(1)]) => ({ id: "p1", status, scenes });

  it("claims the project atomically, then dispatches the workflow", async () => {
    db.videoProject.findUnique.mockResolvedValue(project("ASSETS_READY"));
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    dispatchRenderWorkflow.mockResolvedValue({ workflowUrl: "https://github.com/x" });

    await expect(dispatchCloudRender("p1")).resolves.toEqual({ workflowUrl: "https://github.com/x" });
    const claim = db.videoProject.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({ id: "p1", status: { in: ["ASSETS_READY", "RENDERED", "FAILED"] } });
    expect(claim.data).toMatchObject({ status: "QUEUED_FOR_RENDER", lastError: null, renderRunId: null });
    expect(dispatchRenderWorkflow).toHaveBeenCalledWith("p1");
  });

  it("names the scenes that still need assets", async () => {
    db.videoProject.findUnique.mockResolvedValue(
      project("ASSETS_READY", [complete(0), { ...complete(1), voiceAudioUrl: null }, { ...complete(2), imageUrl: null }]),
    );
    await expect(dispatchCloudRender("p1")).rejects.toThrow(/Scenes 2, 3 still need/);
    expect(db.videoProject.updateMany).not.toHaveBeenCalled();
  });

  it("refuses projects that are already rendering", async () => {
    db.videoProject.findUnique.mockResolvedValue(project("RENDERING"));
    await expect(dispatchCloudRender("p1")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("does not dispatch twice when another request won the claim", async () => {
    db.videoProject.findUnique.mockResolvedValue(project("ASSETS_READY"));
    db.videoProject.updateMany.mockResolvedValue({ count: 0 });
    await expect(dispatchCloudRender("p1")).rejects.toThrow(/already queued/);
    expect(dispatchRenderWorkflow).not.toHaveBeenCalled();
  });

  it("restores the previous status and records the error when GitHub refuses", async () => {
    db.videoProject.findUnique.mockResolvedValue(project("RENDERED"));
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    dispatchRenderWorkflow.mockRejectedValue(new Error("GitHub dispatch failed with 401"));

    await expect(dispatchCloudRender("p1")).rejects.toThrow(/401/);
    expect(db.videoProject.update).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { status: "RENDERED", lastError: "Render dispatch failed: GitHub dispatch failed with 401" },
    });
  });
});

describe("generateProjectAssets", () => {
  it("leaves a fully rendered project untouched when nothing is missing", async () => {
    db.videoProject.findUnique.mockResolvedValue({ id: "p1", status: "RENDERED", scenes: [complete(0), complete(1)] });
    await expect(generateProjectAssets("p1")).resolves.toMatchObject({ generated: 0, failed: [], status: "RENDERED" });
    expect(db.videoProject.update).not.toHaveBeenCalled();
    expect(db.videoProject.updateMany).not.toHaveBeenCalled();
  });

  it("reports locked scenes that are missing assets instead of regenerating them", async () => {
    db.videoProject.findUnique.mockResolvedValue({
      id: "p1",
      status: "SCRIPTED",
      scenes: [complete(0), { ...complete(1), locked: true, voiceAudioUrl: null }],
    });
    await expect(generateProjectAssets("p1")).resolves.toMatchObject({ generated: 0, skippedLocked: [1] });
    expect(db.scene.findUnique).not.toHaveBeenCalled();
  });
});

describe("scene regeneration guards", () => {
  const scene = (overrides: object, status = "SCRIPTED") => ({
    ...complete(0),
    projectId: "p1",
    narrationText: "Hello",
    project: { id: "p1", status, voice: null, channel: { defaultVoice: "en-US-AriaNeural" } },
    ...overrides,
  });

  it("refuses to touch a locked scene", async () => {
    db.scene.findUnique.mockResolvedValue(scene({ locked: true }));
    await expect(regenerateSceneAudio("scene_0")).rejects.toMatchObject({ code: "LOCKED" });
  });

  it("refuses edits while the project is rendering", async () => {
    db.scene.findUnique.mockResolvedValue(scene({}, "RENDERING"));
    await expect(regenerateSceneAudio("scene_0")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("reports a missing scene", async () => {
    db.scene.findUnique.mockResolvedValue(null);
    await expect(regenerateSceneAudio("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("Pinterest visuals", () => {
  it("queues a search for the worker and drops a still image (videos only)", async () => {
    db.scene.findUnique.mockResolvedValue({
      ...complete(0),
      projectId: "p1",
      narrationText: "Hello",
      stockQuery: "rainy street",
      visualSource: "POLLINATIONS",
      project: { id: "p1", status: "ASSETS_READY", format: "SHORT", channel: {} },
    });
    db.scene.update.mockResolvedValue({});
    db.scene.findMany.mockResolvedValue([]);
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    await regenerateSceneVisual("scene_0", { source: "PINTEREST", stockQuery: "neon city" });
    const { data } = db.scene.update.mock.calls[0][0];
    expect(data).toMatchObject({ stockQuery: "neon city", aiClipEngine: "PINTEREST", aiClipStatus: "QUEUED", aiClipPrompt: "neon city" });
    expect(data).toMatchObject({ imageUrl: null });
  });

  it("keeps an existing video while a new search runs", async () => {
    db.scene.findUnique.mockResolvedValue({
      ...complete(0),
      videoClipUrl: "https://cdn/pin.mp4",
      projectId: "p1",
      narrationText: "Hello",
      project: { id: "p1", status: "ASSETS_READY", format: "SHORT", channel: {} },
    });
    db.scene.update.mockResolvedValue({});
    db.scene.findMany.mockResolvedValue([]);
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    await regenerateSceneVisual("scene_0", { source: "PINTEREST", stockQuery: "neon city" });
    expect(db.scene.update.mock.calls[0][0].data).not.toHaveProperty("imageUrl");
  });

  it("does not re-run a failed search automatically", async () => {
    db.scene.findUnique.mockResolvedValue({
      ...complete(0),
      imageUrl: null,
      projectId: "p1",
      narrationText: "Hello",
      stockQuery: "rainy street",
      aiClipEngine: "PINTEREST",
      aiClipStatus: "FAILED",
      aiClipError: "No downloadable video Pin found",
      project: { id: "p1", status: "SCRIPTED", format: "SHORT", channel: {} },
    });
    await expect(regenerateSceneVisual("scene_0", { source: "PINTEREST" })).rejects.toThrow(/Pinterest found no video for "rainy street"/);
    expect(db.scene.update).not.toHaveBeenCalled();
  });

  it("treats a scene waiting on Pinterest as needing no visual work", () => {
    const waiting = { ...complete(0), imageUrl: null, aiClipEngine: "PINTEREST", aiClipStatus: "QUEUED" as const };
    expect(sceneNeedsFill(waiting)).toBe(false);
    expect(sceneNeedsFill({ ...waiting, voiceAudioUrl: null })).toBe(true);
    expect(sceneNeedsFill({ ...waiting, aiClipStatus: "FAILED" as const })).toBe(true);
  });
});

describe("Pollinations fallback", () => {
  const scene = {
    ...complete(0),
    imageUrl: null,
    projectId: "p1",
    narrationText: "Hello",
    visualPrompt: "a fox at dawn",
    stockQuery: "fox dawn",
    visualSource: "POLLINATIONS",
    project: { id: "p1", status: "SCRIPTED", format: "SHORT", channel: {} },
  };

  beforeEach(() => {
    db.scene.findUnique.mockResolvedValue(scene);
    db.scene.update.mockResolvedValue({});
    db.scene.findMany.mockResolvedValue([]);
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    visuals.generatePollinationsImage.mockRejectedValue(new PipelineError("PROVIDER", "Pollinations returned 402"));
    visuals.findStockVisual.mockResolvedValue({ kind: "photo", url: "https://pexels/p.jpg", previewUrl: "https://pexels/p.jpg" });
  });

  it("uses a Pexels visual when Pollinations refuses an automatic fill", async () => {
    vi.stubEnv("PEXELS_API_KEY", "key");
    await regenerateSceneVisual("scene_0");
    expect(db.scene.update.mock.calls[0][0].data).toMatchObject({ visualSource: "PEXELS", imageUrl: "https://pexels/p.jpg", stockQuery: "fox dawn" });
    vi.unstubAllEnvs();
  });

  it("keeps the Pollinations error without a Pexels key, or when the operator typed a prompt", async () => {
    vi.stubEnv("PEXELS_API_KEY", "");
    await expect(regenerateSceneVisual("scene_0")).rejects.toThrow(/402/);
    vi.stubEnv("PEXELS_API_KEY", "key");
    await expect(regenerateSceneVisual("scene_0", { source: "POLLINATIONS", visualPrompt: "a fox" })).rejects.toThrow(/402/);
    vi.unstubAllEnvs();
  });
});

describe("video only", () => {
  const scene = {
    ...complete(0),
    imageUrl: null,
    projectId: "p1",
    narrationText: "Vice City is back, bigger than ever",
    visualPrompt: "neon Miami skyline at night",
    stockQuery: null,
    visualSource: "POLLINATIONS",
    plan: { visualMode: "find", searchQueries: ["miami neon night", "palm trees city night"] },
    aiClipEngine: null,
    aiClipStatus: null,
    project: { id: "p1", status: "SCRIPTED", format: "SHORT", topic: "GTA 6 Vice City map", title: null, channel: { language: "en" } },
  };
  const clip = { key: "pexels:7", source: "pexels", url: "https://px/v.mp4", previewUrl: "https://px/v.jpg", credit: "Video by A on Pexels", hasAudio: true, rank: 0 };
  const none = { clip: null, query: null, errors: [], calls: 6 };

  beforeEach(() => {
    visuals.findStockVisual.mockReset();
    visuals.generatePollinationsImage.mockReset();
    library.findSceneClip.mockReset();
    history.bannedClips.mockReset().mockResolvedValue(new Set(["pexels:1"]));
    history.recordClipUse.mockReset().mockResolvedValue(undefined);
    rewrite.rewriteSearchQueries.mockReset();
    rewrite.rewriteNarration.mockReset();
    flow.flowWorkerStatus.mockReset().mockResolvedValue({ ready: false });
    budget.aiClipAllowed.mockReset().mockResolvedValue(true);
    db.scene.findUnique.mockResolvedValue(scene);
    db.scene.update.mockResolvedValue({});
    db.scene.findMany.mockResolvedValue([]);
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
  });

  it("searches the plan's phrases first, skips banned clips and records the one it uses", async () => {
    library.findSceneClip.mockResolvedValue({ clip, query: "miami neon night", errors: [], calls: 6 });
    await regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true });
    const [queries, options] = library.findSceneClip.mock.calls[0];
    expect(queries.slice(0, 2)).toEqual(["miami neon night", "palm trees city night"]);
    expect(options.banned).toEqual(new Set(["pexels:1"]));
    expect(history.recordClipUse).toHaveBeenCalledWith({ projectId: "p1", sceneId: "scene_0", clipKey: "pexels:7" });
    expect(db.scene.update.mock.calls.at(-1)![0].data).toMatchObject({ videoClipUrl: "https://px/v.mp4", clipKey: "pexels:7", clipHasAudio: true, stockQuery: "miami neon night" });
    expect(visuals.generatePollinationsImage).not.toHaveBeenCalled();
  });

  it("asks Google Flow for a planned generated shot when a worker is ready", async () => {
    db.scene.findUnique.mockResolvedValue({ ...scene, plan: { visualMode: "generate" } });
    flow.flowWorkerStatus.mockResolvedValue({ ready: true });
    await regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true });
    expect(library.findSceneClip).not.toHaveBeenCalled();
    expect(db.scene.update.mock.calls[0][0].data).toMatchObject({ aiClipEngine: "FLOW", aiClipStatus: "QUEUED", imageUrl: null });
  });

  it("rewrites the searches, then the narration, before giving up; never a picture", async () => {
    library.findSceneClip.mockResolvedValue(none);
    rewrite.rewriteSearchQueries.mockResolvedValue(["neon street night"]);
    rewrite.rewriteNarration.mockResolvedValue({ narration: "Miami's neon streets are calling again", searchQueries: ["miami street night"] });
    await expect(regenerateSceneVisual("scene_0", { source: "POLLINATIONS", videoOnly: true })).rejects.toThrow(/No video clip found for scene 1/);
    expect(library.findSceneClip).toHaveBeenCalledTimes(3);
    expect(library.findSceneClip.mock.calls[1][0]).toEqual(["neon street night"]);
    expect(library.findSceneClip.mock.calls[2][0]).toEqual(["miami street night"]);
    const saved = db.scene.update.mock.calls.at(-1)![0].data;
    expect(saved).toMatchObject({ narrationText: "Miami's neon streets are calling again", voiceAudioUrl: null });
    expect(visuals.generatePollinationsImage).not.toHaveBeenCalled();
  });

  it("uses a generated clip when the rewritten searches find nothing", async () => {
    library.findSceneClip.mockResolvedValue(none);
    rewrite.rewriteSearchQueries.mockResolvedValue(["neon street night"]);
    flow.flowWorkerStatus.mockResolvedValue({ ready: true });
    await regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true });
    expect(rewrite.rewriteNarration).not.toHaveBeenCalled();
    expect(db.scene.update.mock.calls.at(-1)![0].data).toMatchObject({ aiClipEngine: "FLOW", aiClipStatus: "QUEUED" });
  });

  it("waits for the libraries when every one of them failed", async () => {
    library.findSceneClip.mockResolvedValue({ clip: null, query: null, errors: ["a", "b"], calls: 2 });
    await expect(regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true })).rejects.toMatchObject({ code: "PROVIDER" });
    expect(rewrite.rewriteSearchQueries).not.toHaveBeenCalled();
  });

  it("moves a game video to a new topic when no gameplay fits a scene, instead of a real-world clip", async () => {
    const game = { ...scene, aiClipEngine: "FOOTAGE", aiClipStatus: "FAILED", aiClipError: "None of the videos fit this scene.", project: { ...scene.project, channel: { language: "en", niche: "GTA 6" } } };
    db.scene.findUnique.mockResolvedValue(game);
    await expect(regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true })).rejects.toThrow(/No gameplay fits scene 1/);
    expect(library.findSceneClip).not.toHaveBeenCalled();
  });

  it("lets a game video fall back to stock only when the footage download failed, never to an AI clip", async () => {
    const game = { ...scene, plan: { visualMode: "generate" }, aiClipEngine: "FOOTAGE", aiClipStatus: "FAILED", aiClipError: "yt-dlp: download timed out", project: { ...scene.project, channel: { language: "en", niche: "GTA 6" } } };
    db.scene.findUnique.mockResolvedValue(game);
    flow.flowWorkerStatus.mockResolvedValue({ ready: true });
    library.findSceneClip.mockResolvedValue({ clip, query: "miami neon night", errors: [], calls: 6 });
    await regenerateSceneVisual("scene_0", { source: "PEXELS", videoOnly: true });
    expect(flow.flowWorkerStatus).not.toHaveBeenCalled();
    expect(db.scene.update.mock.calls.at(-1)![0].data).toMatchObject({ clipKey: "pexels:7" });
  });

  it("tells the autopilot when a scene has no video", async () => {
    library.findSceneClip.mockResolvedValue(none);
    rewrite.rewriteSearchQueries.mockResolvedValue(["x"]);
    rewrite.rewriteNarration.mockResolvedValue({ narration: "y", searchQueries: ["z"] });
    db.scene.findUnique.mockImplementation(async (args: { include?: { project?: { select?: unknown } } }) =>
      args.include?.project && "select" in args.include.project ? { ...scene, voiceAudioUrl: "a", project: { channel: { flowOnly: false } } } : scene,
    );
    const { fillSceneAssets } = await import("./pipeline");
    const result = await fillSceneAssets("scene_0", { visualSource: "PEXELS", videoOnly: true });
    expect(result).toMatchObject({ noVideo: true, generated: [] });
  });
});
