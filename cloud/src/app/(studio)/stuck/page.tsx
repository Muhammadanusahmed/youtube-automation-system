import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { listStuckVideos } from "@/services/stuck";
import { StuckList } from "./stuck-list";

export const metadata: Metadata = { title: "Stuck videos" };
export const dynamic = "force-dynamic";

export default async function StuckPage() {
  const now = new Date();
  const videos = await listStuckVideos(now);
  return (
    <>
      <PageHeader
        title="Stuck videos"
        description="Videos that aren't on YouTube and stopped moving. Retry starts again from where it stopped (files kept, next free slot); Trash deletes it. Autopilot videos that keep failing for 3 days without a render are trashed automatically."
      />
      <StuckList
        now={now.toISOString()}
        videos={videos.map((v) => ({
          ...v,
          scheduledFor: v.scheduledFor?.toISOString() ?? null,
          stuckSince: v.stuckSince.toISOString(),
          autoTrashAt: v.autoTrashAt?.toISOString() ?? null,
        }))}
      />
    </>
  );
}
