import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workerHeartbeat: { findUnique: vi.fn(), upsert: vi.fn() },
  channel: { count: vi.fn(), findMany: vi.fn() },
  videoProject: { findFirst: vi.fn(), count: vi.fn() },
  autopilotEvent: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
  clipJob: { count: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const stuck = vi.hoisted(() => ({ countStuckVideos: vi.fn() }));
vi.mock("./stuck", () => stuck);
const mailer = vi.hoisted(() => ({ mailConfigured: vi.fn(), sendEmail: vi.fn() }));
vi.mock("./mailer", () => mailer);

import { buildAlertEmail, classifyErrors, collectProblems, runHealthCheck, sendTestAlert, studioUrl } from "./healthAlerts";

const NOW = new Date("2026-12-13T12:00:00Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

/** A healthy system: autopilot beat a minute ago, one posting channel that uploaded today. */
function healthy() {
  db.workerHeartbeat.findUnique.mockResolvedValue({ engine: "AUTOPILOT", seenAt: ago(0.02) });
  db.channel.count.mockResolvedValue(1);
  db.channel.findMany.mockImplementation(async (args: { where: { autoPublish?: boolean } }) =>
    args.where.autoPublish ? [{ id: "c1", name: "decibel player", createdAt: ago(500) }] : [],
  );
  db.videoProject.findFirst.mockResolvedValue({ publishedAt: ago(5) });
  db.videoProject.count.mockResolvedValue(0);
  db.autopilotEvent.findMany.mockResolvedValue([]);
  db.autopilotEvent.count.mockResolvedValue(0);
  db.clipJob.count.mockResolvedValue(0);
  stuck.countStuckVideos.mockResolvedValue(0);
}

beforeEach(() => {
  for (const group of Object.values(db)) for (const fn of Object.values(group)) fn.mockReset();
  stuck.countStuckVideos.mockReset();
  mailer.mailConfigured.mockReset();
  mailer.sendEmail.mockReset();
  db.workerHeartbeat.upsert.mockResolvedValue({});
  db.autopilotEvent.create.mockResolvedValue({});
  healthy();
});
afterEach(() => vi.unstubAllEnvs());

describe("classifyErrors", () => {
  it("groups errors by known cause and keeps unknown ones together", () => {
    const problems = classifyErrors(["quotaExceeded on upload", "The request cannot be completed because you have exceeded your quota", "edge-tts returned 403", "weird thing"]);
    expect(problems.map((p) => p.key)).toEqual(["errors:youtube-quota", "errors:voice", "errors:other"]);
    expect(problems[0].detail).toContain("2 dafa");
  });
});

describe("collectProblems", () => {
  it("finds nothing on a healthy system", async () => {
    expect(await collectProblems(NOW)).toEqual([]);
  });

  it("notices a silent autopilot and days without an upload", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue({ engine: "AUTOPILOT", seenAt: ago(30) });
    db.videoProject.findFirst.mockResolvedValue({ publishedAt: ago(75) });
    const keys = (await collectProblems(NOW)).map((p) => p.key);
    expect(keys).toEqual(["autopilot-silent", "no-upload:c1"]);
    expect((await collectProblems(NOW))[1].title).toBe("decibel player par 3 din se koi upload nahi");
  });

  it("stays quiet about the autopilot when no channel uses it", async () => {
    db.channel.count.mockResolvedValue(0);
    db.workerHeartbeat.findUnique.mockResolvedValue(null);
    expect(await collectProblems(NOW)).toEqual([]);
  });

  it("reports a repeated error only once it is a pattern", async () => {
    db.autopilotEvent.findMany.mockResolvedValue([{ message: "Gemini 503" }, { message: "Gemini 503" }]);
    expect(await collectProblems(NOW)).toEqual([]);
    db.autopilotEvent.findMany.mockResolvedValue([{ message: "Gemini 503" }, { message: "Gemini 503" }, { message: "gemini timeout" }]);
    expect((await collectProblems(NOW)).map((p) => p.key)).toEqual(["errors:gemini"]);
  });

  it("reports disconnected channels, private uploads, stuck videos and failing clips", async () => {
    db.channel.findMany.mockImplementation(async (args: { where: { autoPublish?: boolean } }) => (args.where.autoPublish ? [] : [{ id: "c2", name: "Two" }]));
    db.videoProject.count.mockResolvedValue(2);
    stuck.countStuckVideos.mockResolvedValue(7);
    db.clipJob.count.mockResolvedValue(3);
    expect((await collectProblems(NOW)).map((p) => p.key)).toEqual(["disconnected:c2", "locked-private", "stuck", "clips-failed"]);
  });
});

describe("runHealthCheck", () => {
  const silent = () => db.workerHeartbeat.findUnique.mockImplementation(async ({ where }: { where: { engine: string } }) =>
    where.engine === "HEALTH" ? { engine: "HEALTH", seenAt: ago(2) } : { engine: "AUTOPILOT", seenAt: ago(30) },
  );

  it("runs at most hourly unless forced", async () => {
    db.workerHeartbeat.findUnique.mockResolvedValue({ engine: "HEALTH", seenAt: ago(0.5) });
    expect(await runHealthCheck(NOW)).toBeNull();
    expect(db.workerHeartbeat.upsert).not.toHaveBeenCalled();
  });

  it("emails a new problem once and records it", async () => {
    silent();
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: true });
    const result = await runHealthCheck(NOW);
    expect(result?.emailed.map((p) => p.key)).toEqual(["autopilot-silent"]);
    expect(mailer.sendEmail.mock.calls[0][0].subject).toBe("Lumen alert: Autopilot chal hi nahi raha");
    expect(db.autopilotEvent.create.mock.calls[0][0].data).toMatchObject({ level: "info", action: "alert", message: expect.stringContaining("[autopilot-silent]") });
  });

  it("does not email the same problem twice in a day", async () => {
    silent();
    mailer.mailConfigured.mockReturnValue(true);
    db.autopilotEvent.findMany.mockImplementation(async (args: { where: { action: unknown } }) =>
      args.where.action === "alert" ? [{ message: "Emailed: [autopilot-silent] Autopilot chal hi nahi raha" }] : [],
    );
    const result = await runHealthCheck(NOW, { force: true });
    expect(result?.problems).toHaveLength(1);
    expect(result?.emailed).toEqual([]);
    expect(mailer.sendEmail).not.toHaveBeenCalled();
  });

  it("logs once a day when email is not set up, without blocking the first email later", async () => {
    silent();
    mailer.mailConfigured.mockReturnValue(false);
    expect((await runHealthCheck(NOW))?.emailError).toBe("not configured");
    expect(db.autopilotEvent.create.mock.calls[0][0].data.message).not.toContain("[");
    db.autopilotEvent.count.mockResolvedValue(1);
    db.autopilotEvent.create.mockClear();
    await runHealthCheck(NOW, { force: true });
    expect(db.autopilotEvent.create).not.toHaveBeenCalled();
  });

  it("returns the send error and records nothing, so the next check retries", async () => {
    silent();
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: false, error: "Resend 401" });
    expect((await runHealthCheck(NOW))?.emailError).toBe("Resend 401");
    expect(db.autopilotEvent.create).not.toHaveBeenCalled();
  });
});

describe("emails", () => {
  it("lists each problem with what happened and what to do", () => {
    const { subject, text } = buildAlertEmail(
      [
        { key: "a", title: "One", detail: "d1", fix: "f1" },
        { key: "b", title: "Two", detail: "d2", fix: "f2" },
      ],
      "https://studio.example/",
    );
    expect(subject).toBe("Lumen alert: 2 masle channel ko rok rahe hain");
    expect(text).toContain("1. One\n   Kya hua: d1\n   Kya karna hai: f1");
    expect(text).toContain("Studio: https://studio.example/stuck");
  });

  it("finds the studio address from APP_URL or Vercel's domain", () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "app.vercel.app");
    expect(studioUrl()).toBe("https://app.vercel.app");
    vi.stubEnv("APP_URL", "https://mine.example");
    expect(studioUrl()).toBe("https://mine.example");
  });

  it("sends a test email with today's status", async () => {
    mailer.mailConfigured.mockReturnValue(false);
    expect((await sendTestAlert(NOW)).sent).toBe(false);
    expect(mailer.sendEmail).not.toHaveBeenCalled();
    mailer.mailConfigured.mockReturnValue(true);
    mailer.sendEmail.mockResolvedValue({ sent: true });
    expect(await sendTestAlert(NOW)).toEqual({ sent: true, problems: [] });
    expect(mailer.sendEmail.mock.calls[0][0].text).toContain("koi masla nahi");
  });
});
