import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  channel: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  videoProject: { findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), create: vi.fn() },
  autopilotEvent: { create: vi.fn(), deleteMany: vi.fn(), count: vi.fn(async () => 0) },
  scene: { update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn(async () => []), findUnique: vi.fn(async () => ({ sceneIndex: 1, visualPrompt: "a lion", narrationText: "roar", project: { channel: { mascotName: null, mascotLook: null } } })) },
}));
const pipeline = vi.hoisted(() => ({ dispatchCloudRender: vi.fn(), fillSceneAssets: vi.fn(), generateProjectScript: vi.fn() }));
const planner = vi.hoisted(() => ({ proposeTopic: vi.fn() }));
const youtube = vi.hoisted(() => ({ checkYouTubeVisibility: vi.fn() }));
const analytics = vi.hoisted(() => ({ findChannelToAnalyze: vi.fn(), analyzeChannel: vi.fn() }));
const labs = vi.hoisted(() => ({ findChannelForGrowthReview: vi.fn(), runGrowthReview: vi.fn(), packageProject: vi.fn() }));
const publish = vi.hoisted(() => ({ findVideoToAutoPublish: vi.fn(), publishRenderedProject: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./pipeline", async (importActual) => ({ ...(await importActual<typeof import("./pipeline")>()), ...pipeline }));
vi.mock("./topicPlanner", () => planner);
vi.mock("./youtube", () => youtube);
vi.mock("./publish", () => publish);
vi.mock("./analytics", () => analytics);
vi.mock("./labsAutomation", () => labs);
vi.mock("./overdue", () => ({ rescheduleOverdue: vi.fn(async () => 0) }));
vi.mock("./stuck", () => ({ autoTrashStale: vi.fn(async () => []) }));
vi.mock("./clipAutopilot", () => ({ autoClipStep: vi.fn(async () => null) }));
vi.mock("./trendRadar", () => ({ runTrendRadar: vi.fn(async () => 0), latestTrendBrief: vi.fn(async () => null) }));
vi.mock("./gameFootage", () => ({ isGameWorld: vi.fn(async () => false), findGameplayLibrary: vi.fn(async () => []), footageMenu: vi.fn(() => []), rememberFootage: vi.fn(async () => {}) }));
vi.mock("./viewerRequests", () => ({ nextViewerRequest: vi.fn(async () => null), markRequestPlanned: vi.fn(async () => {}), releaseRequests: vi.fn(async () => {}), runViewerRequests: vi.fn(async () => ({ found: 0, answered: 0 })) }));
vi.mock("./campaignScout", () => ({ remindCampaignSubmit: vi.fn(async () => false), runCampaignScout: vi.fn(async () => null) }));
vi.mock("./healthAlerts", () => ({ recordAutopilotHeartbeat: vi.fn(async () => {}), runHealthCheck: vi.fn(async () => null) }));
vi.mock("./officer", () => ({ runOfficer: vi.fn(async () => ({ resolved: [], open: [] })) }));
const flowWorker = vi.hoisted(() => ({ FLOW_ENGINE: "FLOW", flowWorkerStatus: vi.fn(), dropQueuedFlowClips: vi.fn() }));
const flowPlan = vi.hoisted(() => ({ planFlowHook: vi.fn(), planFlowScenes: vi.fn(async () => ({ queued: 2 })) }));
const wan2gp = vi.hoisted(() => ({ queueSceneClip: vi.fn() }));
vi.mock("./wan2gp", () => wan2gp);
vi.mock("./flowWorker", () => flowWorker);
vi.mock("./flowPlan", async (importActual) => ({ ...(await importActual<typeof import("./flowPlan")>()), ...flowPlan }));
const footage = vi.hoisted(() => ({ footageEnabled: vi.fn(() => false), planFootage: vi.fn(), nudgeFootageWorker: vi.fn(async () => false) }));
vi.mock("./footage", async (importActual) => ({ ...(await importActual<typeof import("./footage")>()), ...footage }));
vi.mock("./mastermind", () => ({ findChannelForMastermind: vi.fn(async () => null), runMastermind: vi.fn() }));
const quality = vi.hoisted(() => ({ findVideoToReview: vi.fn(), precheckProject: vi.fn(), qualityGateEnabled: vi.fn(() => false), reviewRenderedProject: vi.fn() }));
vi.mock("./qualityGate", async (importActual) => ({ ...(await importActual<typeof import("./qualityGate")>()), ...quality }));
const sound = vi.hoisted(() => ({ soundForScene: vi.fn(), musicForProject: vi.fn() }));
vi.mock("./sound", () => sound);

import { MAX_AUTOPILOT_FAILURES, PINTEREST_WAIT_MS, PROVIDER_RETRY_MS, autopilotTick, createVideoNow, createVideosAhead } from "./autopilot";

const NOW = new Date("2026-09-29T00:00:00Z"); // Tuesday
const CHANNEL = {
  id: "c1",
  name: "Money Minute",
  niche: "Personal finance",
  targetAudience: null,
  language: "en",
  defaultFormat: "SHORT",
  defaultPrivacy: "UNLISTED",
  defaultScriptPrompt: null,
  postingCron: "0 18 * * *", // daily 18:00 UTC
  postingTimezone: "UTC",
  isActive: true,
  autopilot: true,
  autopilotReview: false,
  autopilotLeadHours: 36,
  autopilotVisualSource: "PEXELS",
  topicBacklog: null as string | null,
};
const ready = (i: number) => ({ id: `s${i}`, sceneIndex: i, locked: false, voiceAudioUrl: "a", imageUrl: "i", videoClipUrl: null, durationSeconds: 3 });
const project = (overrides: object = {}) => ({
  id: "p1",
  channelId: "c1",
  status: "SCRIPTED",
  topic: "Salary day habits",
  title: null,
  autopilotFailures: 0,
  scheduledFor: new Date("2026-09-29T18:00:00Z"),
  scenes: [ready(0), ready(1)],
  ...overrides,
});

/** Route prisma.videoProject.findMany calls by the shape of their query. */
function projectsQuery({
  stale = [],
  work = [],
  scheduled = [],
  recent = [],
  gaveUp = [],
  verify = [],
  pictures = [],
}: { stale?: object[]; work?: object[]; scheduled?: object[]; recent?: object[]; gaveUp?: object[]; verify?: object[]; pictures?: object[] }) {
  db.videoProject.findMany.mockImplementation(async (args: { where?: Record<string, unknown>; take?: number }) => {
    if (args.where?.youtubeVideoId === null && args.where?.scenes) return pictures; // the picture sweep
    if (args.where?.autopilotFailures && (args.where.autopilotFailures as { gte?: number }).gte) return gaveUp;
    if (args.where?.updatedAt) return stale;
    if (args.where?.youtubeLocked === false) return verify;
    if (args.where?.autopilot) return work;
    if (args.where?.status && args.where?.channelId) return work; // Flow-only channels busy with a video
    if (args.where?.scheduledFor) return scheduled;
    if (args.take === 40) return recent;
    throw new Error(`unexpected query ${JSON.stringify(args)}`);
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const group of [...Object.values(db), pipeline, planner, youtube, publish, analytics, labs]) for (const fn of Object.values(group)) fn.mockReset();
  db.channel.findMany.mockResolvedValue([CHANNEL]);
  db.videoProject.create.mockImplementation(async ({ data }) => ({ id: "new1", ...data }));
  projectsQuery({});
  publish.findVideoToAutoPublish.mockResolvedValue(null);
  analytics.findChannelToAnalyze.mockResolvedValue(null);
  labs.findChannelForGrowthReview.mockResolvedValue(null);
  flowWorker.flowWorkerStatus.mockReset().mockResolvedValue({ ready: false });
  flowWorker.dropQueuedFlowClips.mockReset().mockResolvedValue(0);
  flowPlan.planFlowHook.mockReset();
  footage.footageEnabled.mockReset().mockReturnValue(false);
  footage.planFootage.mockReset();
  quality.findVideoToReview.mockReset().mockResolvedValue(null);
  quality.qualityGateEnabled.mockReset().mockReturnValue(false);
  quality.precheckProject.mockReset();
  quality.reviewRenderedProject.mockReset();
  sound.soundForScene.mockReset();
  sound.musicForProject.mockReset();
});

describe("auto-publish catch-up", () => {
  it("publishes a rendered video waiting on an auto-publish channel before anything else", async () => {
    publish.findVideoToAutoPublish.mockResolvedValue({ id: "p9", channelId: "c1", title: "Tax tips", topic: "t" });
    publish.publishRenderedProject.mockResolvedValue({ youtubeVideoId: "abc123def45", locked: false });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "published", projectId: "p9", more: true });
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
  });

  it("logs a failed publish and moves on", async () => {
    publish.findVideoToAutoPublish.mockResolvedValue({ id: "p9", channelId: "c1", title: null, topic: "Tax tips" });
    publish.publishRenderedProject.mockRejectedValue(new Error("quota exceeded"));
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "error", more: true });
    expect(result.message).toContain("quota exceeded");
  });
});

describe("autopilotTick", () => {
  it("does nothing when no channel has autopilot on", async () => {
    db.channel.findMany.mockResolvedValue([]);
    await expect(autopilotTick(NOW)).resolves.toMatchObject({ action: "idle", more: false });
  });

  it("fails renders that stopped reporting, for every project", async () => {
    projectsQuery({ stale: [{ id: "old", channelId: "c1", status: "RENDERING" }] });
    db.videoProject.updateMany.mockResolvedValue({ count: 1 });
    const result = await autopilotTick(NOW);
    expect(result.swept).toBe(1);
    expect(db.videoProject.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: "old", status: "RENDERING" }, data: { status: "FAILED" } });
    expect(db.autopilotEvent.deleteMany).toHaveBeenCalled(); // old activity is pruned
  });

  it("dispatches finished videos before starting anything else", async () => {
    projectsQuery({ work: [project({ id: "draft", status: "DRAFT" }), project({ status: "ASSETS_READY" })] });
    pipeline.dispatchCloudRender.mockResolvedValue({});
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "dispatched", projectId: "p1", more: true });
    expect(pipeline.generateProjectScript).not.toHaveBeenCalled();
  });

  it("waits for an operator on review channels", async () => {
    vi.stubEnv("AUTOPILOT_BUFFER_DAYS", "0");
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotReview: true }]);
    projectsQuery({ work: [project({ status: "ASSETS_READY" })], scheduled: [{ channelId: "c1", scheduledFor: new Date("2026-09-29T18:00:00Z") }, { channelId: "c1", scheduledFor: new Date("2026-09-30T18:00:00Z") }] });
    const result = await autopilotTick(NOW);
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
    expect(result.action).toBe("idle");
  });

  it("retries a failed render and counts the attempt", async () => {
    projectsQuery({ work: [project({ status: "FAILED", autopilotFailures: 1 })] });
    pipeline.dispatchCloudRender.mockResolvedValue({});
    const result = await autopilotTick(NOW);
    expect(result.message).toMatch(/retry 2 of 3/);
    expect(db.videoProject.update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { autopilotFailures: { increment: 1 } } });
  });

  it("fills the first missing, unlocked scene with the channel's visual source", async () => {
    const scenes = [ready(0), { ...ready(1), locked: true, voiceAudioUrl: null }, { ...ready(2), imageUrl: null }];
    projectsQuery({ work: [project({ scenes })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 2, skipped: null, generated: ["visual"], errors: [] });
    const result = await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets).toHaveBeenCalledWith("s2", { visualSource: "PEXELS", videoOnly: true });
    expect(result).toMatchObject({ action: "filled", more: true });
  });

  it("looks for real footage before filling any scene, when footage is on", async () => {
    footage.footageEnabled.mockReturnValue(true);
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }, { ...ready(1), imageUrl: null }] })] });
    footage.planFootage.mockResolvedValue({ sources: 1, matched: 2, scenes: 2, note: "2 of 2 scenes get real footage from 1 video" });
    const result = await autopilotTick(NOW);
    expect(footage.planFootage).toHaveBeenCalledWith("p1", NOW);
    expect(pipeline.fillSceneAssets).not.toHaveBeenCalled();
    expect(result).toMatchObject({ action: "planned", more: true });
  });

  it("fills scenes the footage planner already went through, skipping footage still on its way", async () => {
    footage.footageEnabled.mockReturnValue(true);
    const queued = { ...ready(0), imageUrl: null, aiClipEngine: "FOOTAGE", aiClipStatus: "QUEUED", aiClipUpdatedAt: new Date() };
    const none = { ...ready(1), imageUrl: null, aiClipEngine: "FOOTAGE", aiClipStatus: "FAILED", aiClipUpdatedAt: NOW };
    projectsQuery({ work: [project({ scenes: [queued, none] })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 1, skipped: null, generated: ["visual"], errors: [] });
    await autopilotTick(NOW);
    expect(footage.planFootage).not.toHaveBeenCalled();
    expect(pipeline.fillSceneAssets).toHaveBeenCalledWith("s1", { visualSource: "PEXELS", videoOnly: true });
  });

  it("holds a render while a recent Pinterest search is pending, then renders anyway", async () => {
    const pending = { ...ready(0), aiClipEngine: "PINTEREST", aiClipStatus: "QUEUED", aiClipUpdatedAt: new Date(NOW.getTime() - 60_000) };
    projectsQuery({ work: [project({ status: "ASSETS_READY", scenes: [pending] })] });
    await autopilotTick(NOW);
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();

    const old = { ...pending, aiClipUpdatedAt: new Date(NOW.getTime() - PINTEREST_WAIT_MS - 1) };
    projectsQuery({ work: [project({ status: "ASSETS_READY", scenes: [old] })] });
    pipeline.dispatchCloudRender.mockResolvedValue({});
    await autopilotTick(NOW);
    expect(pipeline.dispatchCloudRender).toHaveBeenCalled();
  });

  it("skips a scene that is waiting on a Pinterest video", async () => {
    const waiting = { ...ready(0), imageUrl: null, aiClipEngine: "PINTEREST", aiClipStatus: "RUNNING", aiClipUpdatedAt: NOW };
    projectsQuery({ work: [project({ scenes: [waiting, { ...ready(1), imageUrl: null }] })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 1, skipped: null, generated: ["visual"], errors: [] });
    await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets).toHaveBeenCalledWith("s1", { visualSource: "PEXELS", videoOnly: true });
  });

  it("counts failures and parks the project as FAILED on the last attempt", async () => {
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), voiceAudioUrl: null }], autopilotFailures: MAX_AUTOPILOT_FAILURES - 1 })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, skipped: null, generated: [], errors: ["Voice: edge-tts failed"] });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "error", more: true });
    expect(result.message).toMatch(/Autopilot gave up/);
    expect(db.videoProject.update.mock.calls[0][0].data).toMatchObject({ autopilotFailures: 3, status: "FAILED" });
  });

  it("waits and retries when only an outside service refused, without using up an attempt", async () => {
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }], autopilotFailures: MAX_AUTOPILOT_FAILURES - 1 })] });
    pipeline.fillSceneAssets.mockResolvedValue({
      sceneIndex: 0,
      skipped: null,
      generated: [],
      errors: ["Visual: Pollinations returned 402"],
      providerOnly: true,
    });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "waiting", more: true });
    const data = db.videoProject.update.mock.calls[0][0].data;
    expect(data).toEqual({ autopilotRetryAt: new Date(NOW.getTime() + PROVIDER_RETRY_MS), lastError: null });
  });

  it("leaves a waiting project alone until its retry time", async () => {
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }], autopilotRetryAt: new Date(NOW.getTime() + 60_000) })] });
    await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets).not.toHaveBeenCalled();
  });

  it("moves the slot to a new topic when a scene has no real video, instead of using a picture", async () => {
    projectsQuery({ work: [project({ title: "GTA 6 hidden island", scenes: [{ ...ready(0), imageUrl: null }] })], recent: [] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, generated: ["audio"], errors: ["Visual: No video clip found"], noVideo: true });
    planner.proposeTopic.mockResolvedValue({ topic: "GTA 6 police chases", model: "m" });
    db.autopilotEvent.count.mockResolvedValue(1);
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "replanned", projectId: "p1" });
    expect(result.message).toContain("switch 2 of 3");
    expect(planner.proposeTopic.mock.calls[0][0].recentTopics.slice(0, 2)).toEqual(["Salary day habits", "GTA 6 hidden island"]);
    expect(db.scene.deleteMany).toHaveBeenCalledWith({ where: { projectId: "p1" } });
    expect(db.videoProject.update.mock.calls[0][0]).toMatchObject({ where: { id: "p1" }, data: { topic: "GTA 6 police chases", title: null, status: "DRAFT" } });
  });

  it("gives up on the slot after three topic switches", async () => {
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }] })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, generated: [], errors: ["Visual: No video clip found"], noVideo: true });
    db.autopilotEvent.count.mockResolvedValue(3);
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("error");
    expect(planner.proposeTopic).not.toHaveBeenCalled();
    expect(db.scene.deleteMany).not.toHaveBeenCalled();
  });

  it("still makes AI images when VIDEO_ONLY is off", async () => {
    vi.stubEnv("VIDEO_ONLY", "off");
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotVisualSource: "POLLINATIONS" }]);
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }] })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, generated: ["visual"], errors: [] });
    await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets.mock.calls[0][1]).toEqual({ visualSource: "POLLINATIONS", voiceOnly: undefined });
    vi.unstubAllEnvs();
  });

  it("turns an AI-image channel into stock video when video only is on", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotVisualSource: "POLLINATIONS" }]);
    projectsQuery({ work: [project({ scenes: [{ ...ready(0), imageUrl: null }] })] });
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, generated: ["visual"], errors: [] });
    await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets.mock.calls[0][1]).toMatchObject({ visualSource: "PEXELS", videoOnly: true });
  });

  it("writes the script for a planned video", async () => {
    projectsQuery({ work: [project({ status: "DRAFT", scenes: [] })] });
    pipeline.generateProjectScript.mockResolvedValue({ title: "Why salaries vanish", scenes: [1, 2, 3, 4, 5, 6] });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "scripted", message: expect.stringMatching(/6 scenes/) });
  });

  it("plans the next open slot from the topic backlog first", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, topicBacklog: "\n  UPI and small shops \nGold in 2026" }]);
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "planned", more: true });
    expect(db.channel.update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { topicBacklog: "Gold in 2026" } });
    expect(db.videoProject.create.mock.calls[0][0].data).toMatchObject({
      topic: "UPI and small shops",
      autopilot: true,
      scheduledFor: new Date("2026-09-29T18:00:00Z"),
      privacy: "UNLISTED",
    });
    expect(planner.proposeTopic).not.toHaveBeenCalled();
  });

  it("asks Gemini for a fresh topic, passing recent ones to avoid repeats", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotLeadHours: 48 }]); // Wednesday's slot is 42h away
    projectsQuery({ scheduled: [{ channelId: "c1", scheduledFor: new Date("2026-09-29T18:00:00Z") }], recent: [{ topic: "Salary day", title: "Why salaries vanish" }] });
    planner.proposeTopic.mockResolvedValue({ topic: "Credit card grace periods", model: "m" });
    const result = await autopilotTick(NOW);
    expect(planner.proposeTopic.mock.calls[0][0].recentTopics).toEqual(["Why salaries vanish", "Salary day"]);
    expect(db.videoProject.create.mock.calls[0][0].data.scheduledFor).toEqual(new Date("2026-09-30T18:00:00Z"));
    expect(result.message).toMatch(/from Gemini/);
  });

  it("stops the run when planning fails, instead of hammering Gemini", async () => {
    planner.proposeTopic.mockRejectedValue(new Error("Gemini rejected the request (401)"));
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "error", more: false });
    expect(db.autopilotEvent.create.mock.calls.at(-1)![0].data).toMatchObject({ level: "error" });
  });

  it("moves on to the next channel when one can't be planned", async () => {
    const broken = { ...CHANNEL, id: "c0", name: "Broken", postingCron: "0 12 * * *" }; // earlier slot, no backlog
    db.channel.findMany.mockResolvedValue([broken, { ...CHANNEL, topicBacklog: "Gold in 2026" }]);
    planner.proposeTopic.mockRejectedValue(new Error("GEMINI_API_KEY is not set"));
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "planned", channelId: "c1", more: true });
    expect(db.autopilotEvent.create.mock.calls[0][0].data).toMatchObject({ level: "error", channelId: "c0" });
  });

  it("pauses planning on a channel whose last autopilot video gave up", async () => {
    projectsQuery({ gaveUp: [{ channelId: "c1" }] });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "idle", more: false, message: expect.stringMatching(/Planning paused/) });
    expect(db.videoProject.create).not.toHaveBeenCalled();
    expect(planner.proposeTopic).not.toHaveBeenCalled();
  });

  it("checks a scheduled video went live once its slot has passed", async () => {
    const slot = new Date("2026-09-28T18:00:00Z");
    projectsQuery({
      verify: [
        { id: "seen", channelId: "c1", title: "Checked after its slot", topic: "t", scheduledFor: slot, youtubeCheckedAt: new Date("2026-09-28T19:00:00Z") },
        { id: "p9", channelId: "c1", title: "Gold in 2026", topic: "t", scheduledFor: slot, youtubeCheckedAt: new Date("2026-09-27T09:00:00Z") },
      ],
    });
    youtube.checkYouTubeVisibility.mockResolvedValue({ visibility: { privacyStatus: "private", publishAt: slot.toISOString() }, locked: true });
    const result = await autopilotTick(NOW);
    expect(youtube.checkYouTubeVisibility).toHaveBeenCalledWith("p9", NOW);
    expect(result).toMatchObject({ action: "verified", projectId: "p9", more: true, message: expect.stringMatching(/still private/) });
    expect(db.autopilotEvent.create.mock.calls.at(-1)![0].data).toMatchObject({ level: "error", action: "verified" });
    expect(db.videoProject.create).not.toHaveBeenCalled(); // planning waits for the next step
  });

  it("marks a video checked when YouTube can't be reached, so it isn't retried every step", async () => {
    projectsQuery({ verify: [{ id: "p9", channelId: "c1", title: null, topic: "Gold", scheduledFor: new Date("2026-09-28T18:00:00Z"), youtubeCheckedAt: null }] });
    youtube.checkYouTubeVisibility.mockRejectedValue(new Error("Google revoked or expired this channel's authorisation"));
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "error", more: true });
    expect(db.videoProject.update).toHaveBeenCalledWith({ where: { id: "p9" }, data: { youtubeCheckedAt: NOW } });
  });

  it("stays idle until a slot enters the lead window", async () => {
    vi.stubEnv("AUTOPILOT_BUFFER_DAYS", "0");
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotLeadHours: 6 }]); // next slot is 18h away
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "idle", more: false });
    expect(db.videoProject.create).not.toHaveBeenCalled();
  });

  it("keeps videos made 3 days ahead, whatever the channel's lead time", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autopilotLeadHours: 6, topicBacklog: "A\nB" }]);
    projectsQuery({ scheduled: [{ channelId: "c1", scheduledFor: new Date("2026-09-29T18:00:00Z") }, { channelId: "c1", scheduledFor: new Date("2026-09-30T18:00:00Z") }] });
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("planned");
    expect(db.videoProject.create.mock.calls[0][0].data.scheduledFor).toEqual(new Date("2026-10-01T18:00:00Z"));
  });

  it("plans at most one video a day even when the schedule has more posting times", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, postingCron: "0 9,18 * * *", topicBacklog: "A\nB" }]);
    projectsQuery({ scheduled: [{ channelId: "c1", scheduledFor: new Date("2026-09-29T09:00:00Z") }] });
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("planned");
    expect(db.videoProject.create.mock.calls[0][0].data.scheduledFor).toEqual(new Date("2026-09-30T09:00:00Z"));
  });

  it("sends unpublished videos that still have pictures back for real clips", async () => {
    projectsQuery({ pictures: [{ id: "p7", title: "Old one", topic: "t", scenes: [{ id: "s1" }, { id: "s2" }] }] });
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("repaired");
    expect(db.scene.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1", "s2"] } }, data: { imageUrl: null, visualSource: "PEXELS" } });
    expect(db.videoProject.update.mock.calls[0][0]).toMatchObject({ where: { id: "p7" }, data: { status: "SCRIPTED", renderedVideoUrl: null, autopilotFailures: 0 } });
  });

  it("checks a finished render's quality before anything else", async () => {
    quality.findVideoToReview.mockResolvedValue({ id: "p3", channelId: "c1", title: "Clip", topic: "t" });
    quality.reviewRenderedProject.mockResolvedValue({ passed: false, score: 52, redo: [1, 3], gaveUp: false, summary: "52/100" });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "reviewed", projectId: "p3" });
    expect(result.message).toMatch(/scenes 2, 4 get new clips/);
  });
});

describe("createVideoNow", () => {
  it("plans a video on the next free slot without waiting for the lead window", async () => {
    db.channel.findUnique.mockResolvedValue({ ...CHANNEL, topicBacklog: "UPI tips\nGold vs FD" });
    db.videoProject.findMany.mockResolvedValue([{ scheduledFor: new Date("2026-09-29T18:00:00Z") }]);
    const created = await createVideoNow("c1", NOW);
    expect(created).toMatchObject({ topic: "UPI tips", autopilot: true });
    const { data } = db.videoProject.create.mock.calls[0][0];
    expect(data).toMatchObject({ channelId: "c1", topic: "UPI tips", autopilot: true });
    expect(data.scheduledFor.toISOString()).toBe("2026-09-30T18:00:00.000Z");
  });

  it("refuses paused channels", async () => {
    db.channel.findUnique.mockResolvedValue({ ...CHANNEL, isActive: false });
    await expect(createVideoNow("c1", NOW)).rejects.toThrow(/paused/);
  });
});

describe("daily performance analysis", () => {
  it("refreshes stats and relearns once a day, then keeps going", async () => {
    analytics.findChannelToAnalyze.mockResolvedValue({ ...CHANNEL });
    analytics.analyzeChannel.mockResolvedValue({ updated: 4, notes: "- Specific rupee amounts in titles win" });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "analyzed", more: true, channelId: "c1" });
    expect(result.message).toContain("lessons updated");
  });
});

describe("Creator Labs automation", () => {
  it("packages a finished video (title, SEO, chapters) before dispatching it", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autoLabs: true }]);
    projectsQuery({ work: [project({ status: "ASSETS_READY", labsAppliedAt: null })] });
    labs.packageProject.mockResolvedValue({ applied: ["title", "SEO"], failed: [] });
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("packaged");
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
  });

  it("dispatches once the video is packaged", async () => {
    db.channel.findMany.mockResolvedValue([{ ...CHANNEL, autoLabs: true }]);
    projectsQuery({ work: [project({ status: "ASSETS_READY", labsAppliedAt: NOW })] });
    pipeline.dispatchCloudRender.mockResolvedValue({});
    expect((await autopilotTick(NOW)).action).toBe("dispatched");
  });

  it("runs the weekly growth review and reports new backlog topics", async () => {
    labs.findChannelForGrowthReview.mockResolvedValue({ ...CHANNEL, autoLabs: true });
    labs.runGrowthReview.mockResolvedValue({ ran: ["yt-audit", "yt-plan"], failed: [], added: ["Topic A", "Topic B"] });
    const result = await autopilotTick(NOW);
    expect(result).toMatchObject({ action: "reviewed", more: true });
    expect(result.message).toContain("2 new topics");
  });
});

describe("making future videos on request", () => {
  it("makes the video for a specific open slot, however far ahead", async () => {
    db.channel.findUnique.mockResolvedValue({ ...CHANNEL, topicBacklog: "Tax saving tips" });
    db.videoProject.findMany.mockResolvedValue([]);
    const at = new Date("2026-10-05T18:00:00Z"); // 6 days ahead, far outside the 36 h lead window
    const created = await createVideoNow("c1", NOW, at);
    expect(created.slot).toEqual(at);
    expect(db.videoProject.create.mock.calls[0][0].data).toMatchObject({ scheduledFor: at, autopilot: true });
  });

  it("refuses a slot that already has a video, or has passed", async () => {
    db.channel.findUnique.mockResolvedValue(CHANNEL);
    const at = new Date("2026-10-05T18:00:00Z");
    db.videoProject.findMany.mockResolvedValue([{ scheduledFor: at }]);
    await expect(createVideoNow("c1", NOW, at)).rejects.toThrow(/already has a video/);
    await expect(createVideoNow("c1", NOW, new Date("2026-09-28T18:00:00Z"))).rejects.toThrow(/already passed/);
  });

  it("makes one video per upcoming free slot", async () => {
    db.channel.findUnique.mockResolvedValue({ ...CHANNEL, topicBacklog: "A topic one\nA topic two\nA topic three" });
    const taken: Date[] = [];
    db.videoProject.findMany.mockImplementation(async () => taken.map((scheduledFor) => ({ scheduledFor })));
    db.videoProject.create.mockImplementation(async ({ data }) => {
      taken.push(data.scheduledFor);
      return { id: `p${taken.length}`, ...data };
    });
    db.channel.update.mockImplementation(async ({ data }) => Object.assign(CHANNEL_STATE, data));
    const CHANNEL_STATE = { topicBacklog: "A topic one\nA topic two\nA topic three" };
    db.channel.findUnique.mockImplementation(async () => ({ ...CHANNEL, ...CHANNEL_STATE }));
    const created = await createVideosAhead("c1", 3, NOW);
    expect(created.map((c) => c.slot?.toISOString())).toEqual(["2026-09-29T18:00:00.000Z", "2026-09-30T18:00:00.000Z", "2026-10-01T18:00:00.000Z"]);
    expect(created.map((c) => c.topic)).toEqual(["A topic one", "A topic two", "A topic three"]);
  });
});

describe("Google Flow hook clips", () => {
  const flowChannel = { ...CHANNEL, flowHookClips: true };
  const readyVideo = () => project({ status: "ASSETS_READY", labsAppliedAt: new Date() });

  it("skips Flow entirely and renders on time when no worker is there", async () => {
    db.channel.findMany.mockResolvedValue([flowChannel]);
    projectsQuery({ work: [readyVideo()] });
    const result = await autopilotTick(NOW);
    expect(result.action).toBe("dispatched");
    expect(flowPlan.planFlowHook).not.toHaveBeenCalled();
  });

  it("has Script Lab plan the hook first when a worker is ready", async () => {
    db.channel.findMany.mockResolvedValue([flowChannel]);
    flowWorker.flowWorkerStatus.mockResolvedValue({ ready: true });
    flowPlan.planFlowHook.mockResolvedValue({ animate: true, prompt: "p", reason: "a reveal", sceneId: "s0" });
    projectsQuery({ work: [readyVideo()] });
    const result = await autopilotTick(NOW);
    expect(flowPlan.planFlowHook).toHaveBeenCalledWith("p1");
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
    expect(result.message).toContain("queued it for your Flow worker");
  });

  it("waits for a queued clip only while a worker is ready, and withdraws it at render", async () => {
    db.channel.findMany.mockResolvedValue([flowChannel]);
    const queued = readyVideo();
    queued.scenes[0] = { ...queued.scenes[0], aiClipEngine: "FLOW", aiClipStatus: "QUEUED", aiClipUpdatedAt: new Date(NOW.getTime() - 60_000) } as never;
    projectsQuery({ work: [queued] });

    flowWorker.flowWorkerStatus.mockResolvedValue({ ready: true });
    expect((await autopilotTick(NOW)).action).not.toBe("dispatched");

    flowWorker.flowWorkerStatus.mockResolvedValue({ ready: false });
    expect((await autopilotTick(NOW)).action).toBe("dispatched");
    expect(flowWorker.dropQueuedFlowClips).toHaveBeenCalledWith("p1", expect.stringContaining("still image"));
  });
});

describe("Google Flow only", () => {
  const onlyChannel = { ...CHANNEL, flowHookClips: true, flowOnly: true };
  const video = (scene: object = {}) => {
    const p = project({ status: "ASSETS_READY", labsAppliedAt: new Date() });
    p.scenes = p.scenes.map((s) => ({ ...s, ...scene })) as never;
    return p;
  };

  it("has Script Lab queue a Flow clip for every scene, worker or not, and doesn't render", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    flowWorker.flowWorkerStatus.mockResolvedValue({ ready: false });
    projectsQuery({ work: [video()] });
    const result = await autopilotTick(NOW);
    expect(flowPlan.planFlowScenes).toHaveBeenCalledWith("p1");
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
    expect(result.message).toContain("every scene is a Flow clip");
  });

  it("never renders with stills while clips are still queued, even with no worker", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    flowWorker.flowWorkerStatus.mockResolvedValue({ ready: false });
    projectsQuery({ work: [video({ aiClipEngine: "FLOW", aiClipStatus: "QUEUED", aiClipUpdatedAt: new Date(NOW.getTime() - 86_400_000) })] });
    expect((await autopilotTick(NOW)).action).not.toBe("dispatched");
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
  });

  it("plans the remaining scenes even while the hook's clip is already queued", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    const v = video();
    v.scenes[0] = { ...v.scenes[0], aiClipEngine: "FLOW", aiClipStatus: "QUEUED", aiClipUpdatedAt: NOW } as never;
    projectsQuery({ work: [v] });
    expect((await autopilotTick(NOW)).action).toBe("planned");
    expect(flowPlan.planFlowScenes).toHaveBeenCalledWith("p1");
  });

  it("asks Flow again for a failed clip", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    projectsQuery({ work: [video({ aiClipEngine: "FLOW", aiClipStatus: "FAILED", aiClipPrompt: "shot" })] });
    const result = await autopilotTick(NOW);
    expect(wan2gp.queueSceneClip).toHaveBeenCalledWith(expect.any(String), "shot", "FLOW");
    expect(result.message).toContain("asked Google Flow again");
    // A Flow hiccup doesn't use up one of the video's attempts.
    expect(db.videoProject.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { autopilotFailures: { increment: 1 } } }));
  });

  it("only charges the video an attempt once a scene has used its Flow retries", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    projectsQuery({ work: [video({ aiClipEngine: "FLOW", aiClipStatus: "FAILED", aiClipPrompt: "shot", aiClipRequestId: "retry:5" })] });
    await autopilotTick(NOW);
    expect(db.videoProject.update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { autopilotFailures: { increment: 1 } } });
  });

  it("treats stock clips as missing: a scene with a Pexels clip still gets a Flow shot", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    projectsQuery({ work: [video({ videoClipUrl: "https://pexels/clip.mp4" })] });
    expect((await autopilotTick(NOW)).action).toBe("planned");
    expect(flowPlan.planFlowScenes).toHaveBeenCalledWith("p1");
    expect(pipeline.dispatchCloudRender).not.toHaveBeenCalled();
  });

  it("sends a voiced video straight to Flow, with no AI images made first", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    const voiced = project({ status: "SCRIPTED", scenes: [0, 1].map((i) => ({ ...ready(i), imageUrl: null })) });
    projectsQuery({ work: [voiced] });
    expect((await autopilotTick(NOW)).action).toBe("planned");
    expect(flowPlan.planFlowScenes).toHaveBeenCalledWith("p1");
    expect(pipeline.fillSceneAssets).not.toHaveBeenCalled();
  });

  it("only voices scenes on a Flow-only channel", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    pipeline.fillSceneAssets.mockResolvedValue({ sceneIndex: 0, generated: ["audio"], errors: [] });
    projectsQuery({ work: [project({ status: "SCRIPTED", scenes: [{ ...ready(0), voiceAudioUrl: null, imageUrl: null }] })] });
    await autopilotTick(NOW);
    expect(pipeline.fillSceneAssets).toHaveBeenCalledWith("s0", expect.objectContaining({ voiceOnly: true }));
  });

  it("renders once every scene is a Flow clip", async () => {
    db.channel.findMany.mockResolvedValue([onlyChannel]);
    projectsQuery({ work: [video({ aiClipEngine: "FLOW", aiClipStatus: null, videoClipUrl: "https://cdn/clip.mp4" })] });
    expect((await autopilotTick(NOW)).action).toBe("dispatched");
    expect(flowWorker.dropQueuedFlowClips).not.toHaveBeenCalled();
  });
});
