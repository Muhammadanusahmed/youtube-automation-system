import { z } from "zod";
import { PipelineError } from "@/lib/errors";
import { rejectUnlessRunner } from "@/lib/runnerAuth";
import { ClipReportSchema, claimNextClip, completeClip } from "@/services/wan2gp";
import { ensureFootageSchema } from "@/lib/footageSchema";

/**
 * The footage worker (.github/workflows/footage-video.yml) claims the next scene waiting for real
 * footage, and reports the clip it cut (or why it couldn't). Authenticated like the other GitHub
 * runners, with `Authorization: Bearer <RENDER_WEBHOOK_SECRET>`; under /api/clips/webhook so the
 * login guard lets it through.
 */
export const dynamic = "force-dynamic";

const BodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claim") }),
  z.object({ action: z.literal("complete"), report: ClipReportSchema }),
]);

export async function POST(request: Request): Promise<Response> {
  const denied = rejectUnlessRunner(request);
  if (denied) return denied;
  await ensureFootageSchema();
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Body must be JSON" }, { status: 400 });
  }
  const parsed = BodySchema.safeParse(payload);
  if (!parsed.success) return Response.json({ error: z.prettifyError(parsed.error) }, { status: 400 });
  try {
    if (parsed.data.action === "claim") return Response.json({ job: await claimNextClip(new Date(), "FOOTAGE") });
    return Response.json(await completeClip(parsed.data.report, "FOOTAGE"));
  } catch (error) {
    if (error instanceof PipelineError) return Response.json({ error: error.message, code: error.code }, { status: error.httpStatus });
    console.error("Footage worker request failed", error);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
