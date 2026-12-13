"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { toActionResult, type ActionResult } from "@/lib/action";
import { requireOperator } from "@/lib/auth";
import { addCreator, deleteCreator, updateCreator, type CreatorPatchSchema, type NewCreatorSchema } from "@/services/clipCreators";

const Id = z.string().min(1);

function refresh() {
  revalidatePath("/clips/creators");
  revalidatePath("/clips");
}

export async function addCreatorAction(input: z.input<typeof NewCreatorSchema>): Promise<ActionResult<{ name: string }>> {
  await requireOperator();
  const result = await toActionResult(async () => ({ name: (await addCreator(input)).name }));
  refresh();
  return result;
}

export async function updateCreatorAction(id: string, patch: z.input<typeof CreatorPatchSchema>): Promise<ActionResult> {
  await requireOperator();
  const result = await toActionResult(async () => {
    await updateCreator(Id.parse(id), patch);
    return null;
  });
  refresh();
  return result;
}

export async function deleteCreatorAction(id: string): Promise<ActionResult> {
  await requireOperator();
  const result = await toActionResult(async () => {
    await deleteCreator(Id.parse(id));
    return null;
  });
  refresh();
  return result;
}
