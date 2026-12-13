import { optionalEnv } from "@/lib/env";
import { errorMessage } from "@/lib/errors";

/**
 * Email through Resend's HTTP API (free: 3,000 emails a month, no server to run). Set
 * RESEND_API_KEY and ALERT_EMAIL. Without your own domain verified in Resend, leave ALERT_FROM unset:
 * Resend then sends from onboarding@resend.dev, which may only email the address you signed up with.
 */

const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function mailConfigured(): boolean {
  return Boolean(optionalEnv("RESEND_API_KEY") && optionalEnv("ALERT_EMAIL"));
}

export async function sendEmail(
  message: { subject: string; text: string; html?: string },
  deps: { fetch?: typeof fetch } = {},
): Promise<{ sent: boolean; error?: string }> {
  const key = optionalEnv("RESEND_API_KEY");
  const to = optionalEnv("ALERT_EMAIL");
  if (!key || !to) return { sent: false, error: "RESEND_API_KEY or ALERT_EMAIL is not set" };
  try {
    const res = await (deps.fetch ?? fetch)(RESEND_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: optionalEnv("ALERT_FROM", "Lumen <onboarding@resend.dev>"),
        to: to.split(",").map((s) => s.trim()).filter(Boolean),
        subject: message.subject.slice(0, 200),
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { sent: false, error: `Resend ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}` };
    return { sent: true };
  } catch (error) {
    return { sent: false, error: errorMessage(error) };
  }
}
