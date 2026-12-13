import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  videoProject: { findMany: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
  autopilotEvent: { create: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const overdue = vi.hoisted(() => ({ rescheduleProject: vi.fn() }));
vi.mock("./overdue", () => overdue);
const projects = vi.hoisted(() => ({ deleteProject: vi.fn() }));
vi.mock("./projects", () => projects);

import { AUTO_TRASH_AFTER_MS, autoTrashStale, diagnoseStuck, listStuckVideos, retryStuckVideo, trashStuckVideo, willAutoTrash } from "./stuck";

const NOW = new Date("2026-12-13T12:00:00Z");
const voiced = { voiceAudioUrl: "a.mp3", imageUrl: "i.png", videoClipUrl: null, durationSeconds: 3 };
const silent = { voiceAudioUrl: null, imageUrl: "i.png", videoClipUrl: null, durationSeconds: 0 };
const blank = { voiceAudioUrl: "a.mp3", imageUrl: null, videoClipUrl: null, durationSeconds: 3 };
const base = { status: "SCRIPTED" as const, renderedVideoUrl: null, lastError: null, autopilotFailures: 0, autopilotRetryAt: null, scenes: [voiced] };

beforeEach(() => {
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
  overdue.rescheduleProject.mockReset();
  projects.deleteProject.mockReset();
  db.autopilotEvent.create.mockResolvedValue({});
});

describe("diagnoseStuck", () => {
  it("names the missing stage and the service's error", () => {
    expect(diagnoseStuck({ ...base, scenes: [voiced, silent, silent], lastError: "edge-tts returned 403\nstack" }, NOW)).toEqual({
      stage: "voice",
      reason: "Voice missing on 2 of 3 scenes: edge-tts returned 403",
    });
    expect(diagnoseStuck({ ...base, scenes: [blank], autopilotFailures: 3 }, NOW)).toEqual({ stage: "visual", reason: "Visual missing on 1 of 1 scenes after 3 attempts" });
  });

  it("tells a rendered video, a script failure and a paused retry apart", () => {
    expect(diagnoseStuck({ ...base, status: "RENDERED", renderedVideoUrl: "v.mp4" }, NOW).stage).toBe("publish");
    expect(diagnoseStuck({ ...base, status: "FAILED", scenes: [], lastError: "Gemini 503" }, NOW)).toEqual({ stage: "failed", reason: "Script failed: Gemini 503" });
    expect(diagnoseStuck({ ...base, scenes: [silent], autopilotRetryAt: new Date(NOW.getTime() + 60_000) }, NOW).reason).toContain("(autopilot retries later)");
    expect(diagnoseStuck({ ...base, status: "ASSETS_READY" }, NOW).stage).toBe("render");
  });

  it("ignores locked scenes when counting what is missing", () => {
    expect(diagnoseStuck({ ...base, scenes: [voiced, { ...silent, locked: true }] }, NOW).stage).toBe("render");
  });
});

describe("willAutoTrash", () => {
  it("only trashes the autopilot's own unrendered videos that hit an error", () => {
    const p = { autopilot: true, renderedVideoUrl: null, status: "SCRIPTED" as const, lastError: "boom", autopilotFailures: 1, autopilotRetryAt: null };
    expect(willAutoTrash(p)).toBe(true);
    expect(willAutoTrash({ ...p, autopilot: false })).toBe(false);
    expect(willAutoTrash({ ...p, renderedVideoUrl: "v.mp4" })).toBe(false);
    expect(willAutoTrash({ ...p, status: "RENDERING" })).toBe(false);
    expect(willAutoTrash({ ...p, lastError: null, autopilotFailures: 0 })).toBe(false); // planned ahead, just waiting
  });
});

describe("listStuckVideos", () => {
  it("lists videos with their stage, reason and auto-trash time", async () => {
    const createdAt = new Date(NOW.getTime() - 24 * 3_600_000);
    db.videoProject.findMany.mockResolvedValue([
      { ...base, id: "p1", title: null, topic: "GTA 6 map", autopilot: true, scheduledFor: null, createdAt, updatedAt: createdAt, channel: { id: "c1", name: "Decibel" }, scenes: [silent], lastError: "edge-tts 403" },
    ]);
    const [video] = await listStuckVideos(NOW);
    expect(video).toMatchObject({ id: "p1", title: "GTA 6 map", stage: "voice", autopilot: true });
    expect(video.autoTrashAt).toEqual(new Date(createdAt.getTime() + AUTO_TRASH_AFTER_MS));
    const where = db.videoProject.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ youtubeVideoId: null, status: { not: "PUBLISHED" } });
  });
});

describe("retry and trash", () => {
  it("retry reschedules with fresh attempts and logs it", async () => {
    db.videoProject.findUnique.mockResolvedValue({ title: "T", topic: "t", channelId: "c1" });
    const { message } = await retryStuckVideo("p1", NOW);
    expect(overdue.rescheduleProject).toHaveBeenCalledWith("p1", NOW);
    expect(message).toContain("retried");
    expect(db.autopilotEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "retried", projectId: "p1" }) });
  });

  it("trash deletes the video and logs it", async () => {
    db.videoProject.findUnique.mockResolvedValue({ title: null, topic: "t", channelId: "c1" });
    await trashStuckVideo("p1");
    expect(projects.deleteProject).toHaveBeenCalledWith("p1");
    expect(db.autopilotEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "trashed" }) });
  });

  it("trash refuses a missing video", async () => {
    db.videoProject.findUnique.mockResolvedValue(null);
    await expect(trashStuckVideo("nope")).rejects.toThrow("not found");
    expect(projects.deleteProject).not.toHaveBeenCalled();
  });
});

describe("autoTrashStale", () => {
  it("deletes only stale, failing, unrendered autopilot videos, re-checking in the delete", async () => {
    db.videoProject.findMany.mockResolvedValue([
      { id: "p1", title: "Old", topic: "t", channelId: "c1" },
      { id: "p2", title: "Rendered meanwhile", topic: "t", channelId: "c1" },
    ]);
    db.videoProject.deleteMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await autoTrashStale(NOW)).toEqual(["Old"]);
    const where = db.videoProject.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ autopilot: true, renderedVideoUrl: null, youtubeVideoId: null, createdAt: { lt: new Date(NOW.getTime() - AUTO_TRASH_AFTER_MS) } });
    expect(where.status.in).not.toContain("RENDERED");
    expect(db.videoProject.deleteMany.mock.calls[0][0].where).toMatchObject({ id: "p1", autopilot: true, renderedVideoUrl: null });
    expect(db.autopilotEvent.create).toHaveBeenCalledTimes(1);
  });
});
