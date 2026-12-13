import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { prisma } from "@/lib/prisma";
import { listCreators } from "@/services/clipCreators";
import { CreatorForm, CreatorList } from "./creators-workspace";

export const metadata: Metadata = { title: "Clip creators" };
export const dynamic = "force-dynamic";

export default async function CreatorsPage() {
  const [creators, channels] = await Promise.all([
    listCreators(),
    prisma.channel.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  return (
    <>
      <PageHeader
        title="Clip creators"
        description="Creators who allowed a channel to clip their videos. Their videos can only be clipped while they're on this list and active, and every clip credits them."
        actions={
          <Link href="/clips" className={buttonVariants({ variant: "outline" })}>
            Back to Clips
          </Link>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <CreatorForm channels={channels} />
        <CreatorList
          creators={creators.map((c) => ({
            id: c.id,
            name: c.name,
            url: c.url,
            channelName: c.channel.name,
            permissionProof: c.permissionProof,
            permissionDate: c.permissionDate?.toISOString() ?? null,
            terms: c.terms,
            creditLine: c.creditLine,
            active: c.active,
            autoClip: c.autoClip,
            lastCheckedAt: c.lastCheckedAt?.toISOString() ?? null,
            clipJobs: c._count.clipJobs,
          }))}
        />
      </div>
    </>
  );
}
