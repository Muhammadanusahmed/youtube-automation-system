import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const health = vi.hoisted(() => ({ runHealthCheck: vi.fn() }));
vi.mock("@/services/healthAlerts", () => health);
vi.mock("@/services/campaignScout", () => ({ runCampaignScout: vi.fn(async () => null) }));

import { GET } from "./route";

const SECRET = "x".repeat(40);
const call = (auth?: string) => GET(new Request("https://app/api/autopilot/tick/health", { headers: auth ? { authorization: auth } : {} }));

beforeEach(() => {
  health.runHealthCheck.mockReset();
  vi.stubEnv("CRON_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/autopilot/tick/health", () => {
  it("refuses callers without Vercel's cron secret", async () => {
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    expect(health.runHealthCheck).not.toHaveBeenCalled();
  });

  it("runs a forced check and reports what was emailed", async () => {
    health.runHealthCheck.mockResolvedValue({ problems: [{ key: "stuck" }, { key: "locked-private" }], emailed: [{ key: "stuck" }] });
    const res = await call(`Bearer ${SECRET}`);
    expect(await res.json()).toEqual({ problems: ["stuck", "locked-private"], emailed: ["stuck"], emailError: null, scout: null });
    expect(health.runHealthCheck).toHaveBeenCalledWith(expect.any(Date), { force: true });
  });
});
