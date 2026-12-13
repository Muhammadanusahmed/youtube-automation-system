import { z } from "zod";
import type { ClipCreator } from "@/generated/prisma/client";
import { ensureCreatorSchema } from "@/lib/ensureSchema";
import { PipelineError } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { resolveYouTubeChannel } from "./videoResearch";

/**
 * Creators who allowed a channel to clip their videos, with the record of that permission. Clip
 * jobs on someone else's video are refused unless its uploader is on the channel's active list,
 * and every clip's description carries the creator's credit line.
 */

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || null);

export const NewCreatorSchema = z.object({
  channelId: z.string().min(1, "Pick a channel"),
  link: z.string().trim().min(3, "Paste the creator's channel link or @handle"),
  permissionProof: z.string().trim().min(5, "Paste where they gave permission: a link to their comment, post or email, or a short note").max(4000),
  permissionDate: z
    .string()
    .optional()
    .transform((v) => (v ? new Date(v) : null))
    .refine((d) => d === null || !Number.isNaN(d.getTime()), "Invalid date"),
  terms: optionalText(2000),
  creditLine: optionalText(300),
  autoClip: z.boolean().default(false),
});

export const CreatorPatchSchema = z.object({
  active: z.boolean().optional(),
  autoClip: z.boolean().optional(),
  permissionProof: z.string().trim().min(5).max(4000).optional(),
  terms: z.string().trim().max(2000).nullable().optional(),
  creditLine: z.string().trim().max(300).nullable().optional(),
});

/** The line every clip of this creator carries in its description. */
export function creditFor(creator: Pick<ClipCreator, "name" | "url" | "creditLine">): string {
  return creator.creditLine?.trim() || `Credit: ${creator.name} (${creator.url}). Clipped with the creator's permission.`;
}

export async function addCreator(raw: z.input<typeof NewCreatorSchema>) {
  const input = NewCreatorSchema.parse(raw);
  await ensureCreatorSchema();
  const channel = await prisma.channel.findUnique({ where: { id: input.channelId }, select: { id: true, youtubeChannelId: true } });
  if (!channel) throw new PipelineError("NOT_FOUND", "Channel not found.");
  const found = await resolveYouTubeChannel(input.link);
  if (channel.youtubeChannelId && found.id === channel.youtubeChannelId) {
    throw new PipelineError("CONFLICT", "That's this channel itself; its own videos can always be clipped.");
  }
  const existing = await prisma.clipCreator.findUnique({ where: { channelId_youtubeChannelId: { channelId: channel.id, youtubeChannelId: found.id } } });
  if (existing) throw new PipelineError("CONFLICT", `${found.title} is already on this channel's list.`);
  return prisma.clipCreator.create({
    data: {
      channelId: channel.id,
      youtubeChannelId: found.id,
      name: found.title,
      url: found.url,
      permissionProof: input.permissionProof,
      permissionDate: input.permissionDate,
      terms: input.terms,
      creditLine: input.creditLine,
      autoClip: input.autoClip,
    },
  });
}

export async function updateCreator(id: string, raw: z.input<typeof CreatorPatchSchema>) {
  const patch = CreatorPatchSchema.parse(raw);
  await ensureCreatorSchema();
  return prisma.clipCreator.update({ where: { id }, data: patch });
}

export async function deleteCreator(id: string) {
  await ensureCreatorSchema();
  await prisma.clipCreator.delete({ where: { id } });
}

export async function listCreators() {
  await ensureCreatorSchema();
  return prisma.clipCreator.findMany({
    orderBy: [{ active: "desc" }, { name: "asc" }],
    include: { channel: { select: { id: true, name: true } }, _count: { select: { clipJobs: true } } },
  });
}

/**
 * Who may be clipped for this channel: null for the channel's own video, the approved creator
 * otherwise. Throws when the uploader hasn't given this channel permission.
 */
export async function requireClipPermission(channelId: string, video: { channelId: string | null; channel: string }) {
  await ensureCreatorSchema();
  const channel = await prisma.channel.findUnique({ where: { id: channelId }, select: { name: true, youtubeChannelId: true } });
  if (!channel) throw new PipelineError("NOT_FOUND", "Channel not found.");
  if (video.channelId && channel.youtubeChannelId === video.channelId) return null;
  const creator = video.channelId
    ? await prisma.clipCreator.findUnique({ where: { channelId_youtubeChannelId: { channelId, youtubeChannelId: video.channelId } } })
    : null;
  if (!creator || !creator.active) {
    throw new PipelineError(
      "CONFLICT",
      `This video is from ${video.channel || "another channel"}, who isn't on ${channel.name}'s allowed creators list${creator ? " (paused)" : ""}. ` +
        "Add them under Clips → Creators with their permission first.",
    );
  }
  return creator;
}
