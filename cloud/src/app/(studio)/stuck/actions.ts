"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { toActionResult, type ActionResult } from "@/lib/action";
import { requireOperator } from "@/lib/auth";
import { sendTestAlert } from "@/services/healthAlerts";
import { retryStuckVideo, trashStuckVideo } from "@/services/stuck";

const Id = z.string().min(1);

function refresh() {
  revalidatePath("/stuck");
  revalidatePath("/");
}

/** Retry a stuck video from where it stopped, with fresh attempts, in its channel's next free slot. */
export async function retryStuckAction(projectId: string): Promise<ActionResult<{ message: string }>> {
  await requireOperator();
  const result = await toActionResult(() => retryStuckVideo(Id.parse(projectId)));
  refresh();
  return result;
}

/** Delete a stuck video and its scenes. */
export async function trashStuckAction(projectId: string): Promise<ActionResult<{ message: string }>> {
  await requireOperator();
  const result = await toActionResult(() => trashStuckVideo(Id.parse(projectId)));
  refresh();
  return result;
}

/** Retry or trash every listed video at once. */
export async function bulkStuckAction(projectIds: string[], mode: "retry" | "trash"): Promise<ActionResult<{ done: number; failed: string[] }>> {
  await requireOperator();
  const result = await toActionResult(async () => {
    const ids = z.array(Id).max(200).parse(projectIds);
    const failed: string[] = [];
    let done = 0;
    for (const id of ids) {
      try {
        await (mode === "retry" ? retryStuckVideo(id) : trashStuckVideo(id));
        done++;
      } catch (error) {
        failed.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { done, failed };
  });
  refresh();
  return result;
}

/** Email a test alert (with today's problems), to check RESEND_API_KEY and ALERT_EMAIL. */
export async function testAlertEmailAction(): Promise<ActionResult<{ message: string }>> {
  await requireOperator();
  return toActionResult(async () => {
    const result = await sendTestAlert();
    if (!result.sent) throw new Error(`Email nahi gaya: ${result.error ?? "unknown error"}`);
    return { message: `Test email bhej di${result.problems.length ? ` (${result.problems.length} masle shamil)` : ""}. Inbox aur spam dono dekhein.` };
  });
}
