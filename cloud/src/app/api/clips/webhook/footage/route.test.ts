import { beforeEach, describe, expect, it, vi } from "vitest";

const wan2gp = vi.hoisted(() => ({ claimNextClip: vi.fn(), completeClip: vi.fn() }));
vi.mock("@/services/wan2gp", async (importActual) => ({ ...(await importActual<typeof import("@/services/wan2gp")>()), ...wan2gp }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { POST } from "./route";

const SECRET = "x".repeat(40);
const call = (body: unknown, auth: string | null = `Bearer ${SECRET}`) =>
  POST(
    new Request("http://localhost/api/clips/webhook/footage", {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("POST /api/clips/webhook/footage", () => {
  beforeEach(() => {
    vi.stubEnv("RENDER_WEBHOOK_SECRET", SECRET);
    wan2gp.claimNextClip.mockReset();
    wan2gp.completeClip.mockReset();
  });

  it("only answers the GitHub runner", async () => {
    expect((await call({ action: "claim" }, null)).status).toBe(401);
    expect(wan2gp.claimNextClip).not.toHaveBeenCalled();
  });

  it("claims footage jobs only", async () => {
    wan2gp.claimNextClip.mockResolvedValue(null);
    const res = await call({ action: "claim" });
    expect(await res.json()).toEqual({ job: null });
    expect(wan2gp.claimNextClip).toHaveBeenCalledWith(expect.any(Date), "FOOTAGE");
  });

  it("records the worker's report", async () => {
    wan2gp.completeClip.mockResolvedValue({ applied: true });
    const report = { ok: false, sceneId: "s1", claimedAt: "2026-12-15T10:00:00.000Z", error: "Sign in to confirm you're not a bot" };
    const res = await call({ action: "complete", report });
    expect(await res.json()).toEqual({ applied: true });
    expect(wan2gp.completeClip).toHaveBeenCalledWith(report, "FOOTAGE");
  });

  it("rejects malformed bodies", async () => {
    expect((await call("{oops")).status).toBe(400);
    expect((await call({ action: "delete" })).status).toBe(400);
  });
});
