import { afterEach, describe, expect, it, vi } from "vitest";
import { mailConfigured, sendEmail } from "./mailer";

afterEach(() => vi.unstubAllEnvs());

describe("sendEmail", () => {
  it("does nothing until the key and address are set", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("ALERT_EMAIL", "me@example.com");
    const fetch = vi.fn();
    expect(mailConfigured()).toBe(false);
    expect(await sendEmail({ subject: "s", text: "t" }, { fetch })).toEqual({ sent: false, error: "RESEND_API_KEY or ALERT_EMAIL is not set" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts to Resend with every listed address", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_key");
    vi.stubEnv("ALERT_EMAIL", "a@example.com, b@example.com");
    vi.stubEnv("ALERT_FROM", "");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await sendEmail({ subject: "Hi", text: "Body" }, { fetch })).toEqual({ sent: true });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_key");
    expect(JSON.parse(init.body as string)).toEqual({ from: "Lumen <onboarding@resend.dev>", to: ["a@example.com", "b@example.com"], subject: "Hi", text: "Body" });
  });

  it("reports Resend's refusal instead of throwing", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_key");
    vi.stubEnv("ALERT_EMAIL", "a@example.com");
    const fetch = vi.fn(async () => new Response("domain not verified", { status: 403 }));
    expect(await sendEmail({ subject: "s", text: "t" }, { fetch })).toEqual({ sent: false, error: "Resend 403: domain not verified" });
    const failing = vi.fn(async () => {
      throw new Error("network down");
    });
    expect(await sendEmail({ subject: "s", text: "t" }, { fetch: failing })).toEqual({ sent: false, error: "network down" });
  });
});
