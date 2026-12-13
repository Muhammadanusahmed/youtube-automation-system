import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ SESSION_COOKIE: "s", verifySessionToken: vi.fn() }));

import { config } from "./proxy";

describe("proxy matcher", () => {
  it("lets Vercel's daily health check past the login guard", () => {
    expect(new RegExp(`^${config.matcher[0]}$`).test("/api/autopilot/tick/health")).toBe(false);
  });
});
