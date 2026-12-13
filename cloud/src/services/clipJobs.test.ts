import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const clipJob = { findUnique: vi.fn(), update: vi.fn() };
  return {
    clipJob,
    channel: { findUniqueOrThrow: vi.fn(), findUnique: vi.fn(async () => ({ defaultVoice: "en-US-GuyNeural" })) },
    videoProject: { create: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ clipJob, $queryRaw: vi.fn(async () => []) })),
  };
});
const dispatch = vi.hoisted(() => ({ dispatchRepositoryEvent: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/storage", () => ({
  createSignedUpload: vi.fn(async (path: string) => ({ url: `https://signed/${path}`, method: "PUT", headers: {}, publicUrl: `https://cdn/${path}` })),
  publicObjectUrl: (path: string) => `https://cdn/${path}`,
  uploadObject: vi.fn(async (path: string) => `https://cdn/${path}`),
}));
const tts = vi.hoisted(() => ({ synthesizeSpeech: vi.fn(async () => ({ audio: Buffer.from("x"), contentType: "audio/mpeg", durationSeconds: 2, wordTimings: [], voice: "v" })) }));
vi.mock("./ttsGenerator", () => tts);
vi.mock("./renderDispatcher", () => dispatch);
vi.mock("@/lib/ensureSchema", () => ({ ensureCreatorSchema: vi.fn(async () => undefined) }));
vi.mock("./youtube", () => ({ getChannelAccessToken: vi.fn() }));

const { handleClipEvent, renderClipJob } = await import("./clipJobs");

const JOB = "cabcdefghijklmnopqrstuvw";
const moment = (id: string, extra: object = {}) => ({
  id, start: 10, end: 40, title: `T ${id}`, hook: "hook", reason: "r", score: 80, focusX: 0.5, selected: true, status: "pending", captions: [], ...extra,
});
let row: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  row = { id: JOB, channelId: "ch1", videoId: "dQw4w9WgXcQ", sourceTitle: "Talk", durationSeconds: 600, status: "RENDERING", layout: "crop", burnCaptions: true, moments: [moment("a"), moment("b", { selected: false })], renderRunId: null, lastError: null, channel: { id: "ch1", name: "Main" } };
  db.clipJob.findUnique.mockImplementation(async () => structuredClone(row));
  db.clipJob.update.mockImplementation(async ({ data }: { data: object }) => Object.assign(row, data));
  db.channel.findUniqueOrThrow.mockResolvedValue({ defaultPrivacy: "PRIVATE" });
  db.videoProject.create.mockResolvedValue({ id: "proj1" });
});

const ids = { jobId: JOB, runId: "99" };

it("started hands the worker only the selected moments", async () => {
  const order = (await handleClipEvent({ event: "started", ...ids })) as { moments: Array<{ id: string }>; sourceUrl: string };
  expect(order.moments.map((m) => m.id)).toEqual(["a"]);
  expect(order.sourceUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  expect(row.renderRunId).toBe("99");
});

it("clip-done creates a rendered Short project once", async () => {
  await handleClipEvent({ event: "clip-done", ...ids, momentId: "a", bytes: 123 });
  expect(db.videoProject.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "RENDERED", format: "SHORT", title: "T a", renderedVideoUrl: `https://cdn/clips/${JOB}/a.mp4` }) }),
  );
  expect((row.moments as Array<{ id: string; status: string; projectId?: string }>)[0]).toMatchObject({ status: "done", projectId: "proj1" });
  await handleClipEvent({ event: "clip-done", ...ids, momentId: "a", bytes: 123 });
  expect(db.videoProject.create).toHaveBeenCalledTimes(1);
});

it("finished marks clips the worker never reported as failed", async () => {
  row.moments = [moment("a", { status: "rendering" }), moment("b", { status: "done", projectId: "p" })];
  await handleClipEvent({ event: "finished", ...ids });
  expect(row.status).toBe("DONE");
  expect((row.moments as Array<{ status: string }>).map((m) => m.status)).toEqual(["failed", "done"]);
});

it("a failed run with nothing done fails the job", async () => {
  await handleClipEvent({ event: "failed", ...ids, error: "runner died" });
  expect(row).toMatchObject({ status: "FAILED", lastError: "runner died" });
});

describe("renderClipJob", () => {
  beforeEach(() => {
    row.status = "REVIEW";
  });

  it("dispatches the GitHub workflow", async () => {
    await expect(renderClipJob(JOB)).resolves.toMatchObject({ count: 1 });
    expect(dispatch.dispatchRepositoryEvent).toHaveBeenCalledWith("clip-video", { job_id: JOB });
    expect(row.status).toBe("RENDERING");
  });

  it("goes back to review when the dispatch fails", async () => {
    dispatch.dispatchRepositoryEvent.mockRejectedValueOnce(new Error("GitHub dispatch failed with 401"));
    await expect(renderClipJob(JOB)).rejects.toThrow(/401/);
    expect(row).toMatchObject({ status: "REVIEW", lastError: "GitHub dispatch failed with 401" });
  });
});

it("clip-done credits an approved creator in the description", async () => {
  row.creator = { name: "GTA Guy", url: "https://www.youtube.com/@gtaguy", creditLine: null };
  await handleClipEvent({ event: "clip-done", ...ids, momentId: "a", bytes: 123 });
  const description = db.videoProject.create.mock.calls[0][0].data.description as string;
  expect(description).toContain("From the full video: https://youtu.be/dQw4w9WgXcQ?t=10");
  expect(description).toContain("Credit: GTA Guy (https://www.youtube.com/@gtaguy). Clipped with the creator's permission.");
});

it("clip-done puts a daily auto-clip into the channel's next free slot", async () => {
  row.autoCreated = true;
  db.channel.findUniqueOrThrow.mockResolvedValue({ id: "ch1", name: "Main", defaultPrivacy: "PUBLIC", postingCron: "0 17 * * *", postingTimezone: "UTC", isActive: true });
  (db.videoProject as unknown as { findMany: ReturnType<typeof vi.fn> }).findMany = vi.fn(async () => []);
  await handleClipEvent({ event: "clip-done", ...ids, momentId: "a", bytes: 123 });
  const data = db.videoProject.create.mock.calls[0][0].data as { scheduledFor: Date | null };
  expect(data.scheduledFor).toBeInstanceOf(Date);
  expect(data.scheduledFor!.getUTCHours()).toBe(17);
});

it("render voices each clip's hook as an intro, and still renders when a voice fails", async () => {
  row.status = "REVIEW";
  row.moments = [moment("a"), moment("c", { hook: "second" })];
  tts.synthesizeSpeech.mockImplementationOnce(async () => {
    throw new Error("edge-tts 403");
  });
  await renderClipJob(JOB);
  const moments = row.moments as Array<{ id: string; introAudioUrl?: string | null }>;
  expect(moments.find((m) => m.id === "a")!.introAudioUrl ?? null).toBeNull();
  expect(moments.find((m) => m.id === "c")!.introAudioUrl).toBe(`https://cdn/clips/${JOB}/c-intro.mp3`);
  expect(tts.synthesizeSpeech).toHaveBeenCalledWith("second", expect.objectContaining({ voice: "en-US-GuyNeural" }));
  expect(dispatch.dispatchRepositoryEvent).toHaveBeenCalled();
});

it("started hands the worker each clip's hook and intro voice", async () => {
  row.moments = [moment("a", { introAudioUrl: "https://cdn/i.mp3" })];
  const order = (await handleClipEvent({ event: "started", ...ids })) as { moments: Array<{ hook?: string; introAudioUrl?: string | null }> };
  expect(order.moments[0]).toMatchObject({ hook: "hook", introAudioUrl: "https://cdn/i.mp3" });
});
