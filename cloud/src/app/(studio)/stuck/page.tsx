import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { mailConfigured } from "@/services/mailer";
import { collectProblems } from "@/services/healthAlerts";
import { listStuckVideos } from "@/services/stuck";
import { AlertsCard } from "./alerts-card";
import { StuckList } from "./stuck-list";

export const metadata: Metadata = { title: "Stuck videos" };
export const dynamic = "force-dynamic";

export default async function StuckPage() {
  const now = new Date();
  const [videos, problems] = await Promise.all([listStuckVideos(now), collectProblems(now).catch(() => [])]);
  return (
    <>
      <PageHeader
        title="Stuck videos"
        description="Videos that aren't on YouTube and stopped moving. Retry starts again from where it stopped (files kept, next free slot); Trash deletes it. Autopilot videos that keep failing for 3 days without a render are trashed automatically."
      />
      <AlertsCard configured={mailConfigured()} problems={problems.map(({ key, title, fix }) => ({ key, title, fix }))} />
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
