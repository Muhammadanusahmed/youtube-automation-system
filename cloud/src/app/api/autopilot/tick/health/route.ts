import { errorMessage } from "@/lib/errors";
import { rejectUnlessBearer } from "@/lib/runnerAuth";
import { runCampaignScout } from "@/services/campaignScout";
import { runHealthCheck } from "@/services/healthAlerts";

/**
 * Daily health check (under the tick path, so the login guard already lets it through), run by Vercel Cron (vercel.json) with `Authorization: Bearer <CRON_SECRET>`.
 * It runs even when GitHub Actions (and so the autopilot) has stopped, which is exactly when an
 * email is needed most. Problems already emailed in the last day are not sent again.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  const denied = rejectUnlessBearer(request, "CRON_SECRET");
  if (denied) return denied;
  try {
    const result = await runHealthCheck(new Date(), { force: true });
    // The daily campaign scout too, in case the autopilot itself isn't running.
    const scout = await runCampaignScout(new Date()).catch((error) => ({ error: errorMessage(error) }));
    return Response.json({
      problems: result?.problems.map((p) => p.key) ?? [],
      emailed: result?.emailed.map((p) => p.key) ?? [],
      emailError: result?.emailError ?? null,
      scout: scout ? { emailed: "emailed" in scout ? scout.emailed.length : 0, error: scout.error ?? null } : null,
    });
  } catch (error) {
    console.error("Daily health check failed", error);
    return Response.json({ error: errorMessage(error) }, { status: 500 });
  }
}
