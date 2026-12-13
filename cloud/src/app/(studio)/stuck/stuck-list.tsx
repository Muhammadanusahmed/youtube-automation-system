"use client";

import { LoaderCircle, RotateCcw, Trash2 } from "lucide-react";
import Link from "next/link";
import { useTransition } from "react";
import { toast } from "sonner";
import { timeAgo } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { bulkStuckAction, retryStuckAction, trashStuckAction } from "./actions";

export interface StuckRow {
  id: string;
  title: string;
  channel: { id: string; name: string };
  autopilot: boolean;
  stage: string;
  reason: string;
  scheduledFor: string | null;
  stuckSince: string;
  autoTrashAt: string | null;
}

const STAGE_LABEL: Record<string, string> = {
  topic: "topic",
  script: "script",
  voice: "voice",
  visual: "visual",
  render: "render",
  publish: "publish",
  failed: "failed",
};

function RowActions({ id, title }: { id: string; title: string }) {
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: true; data: { message: string } } | { ok: false; error: string }>) =>
    start(async () => {
      const result = await fn();
      if (result.ok) toast.success(result.data.message);
      else toast.error(result.error);
    });
  return (
    <div className="flex shrink-0 gap-2">
      <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => retryStuckAction(id))} title="Start again from where it stopped">
        {pending ? <LoaderCircle className="animate-spin" /> : <RotateCcw />} Retry
      </Button>
      <Button
        size="sm"
        variant="destructive"
        disabled={pending}
        onClick={() => {
          if (confirm(`Delete "${title}"? This can't be undone.`)) run(() => trashStuckAction(id));
        }}
      >
        <Trash2 /> Trash
      </Button>
    </div>
  );
}

function BulkActions({ ids }: { ids: string[] }) {
  const [pending, start] = useTransition();
  const run = (mode: "retry" | "trash") =>
    start(async () => {
      const result = await bulkStuckAction(ids, mode);
      if (!result.ok) return void toast.error(result.error);
      const { done, failed } = result.data;
      toast[failed.length ? "warning" : "success"](`${mode === "retry" ? "Retried" : "Trashed"} ${done} video${done === 1 ? "" : "s"}${failed.length ? `; ${failed.length} failed: ${failed[0]}` : ""}`);
    });
  return (
    <div className="flex gap-2">
      <Button size="sm" variant="outline" disabled={pending} onClick={() => run("retry")}>
        {pending ? <LoaderCircle className="animate-spin" /> : <RotateCcw />} Retry all
      </Button>
      <Button
        size="sm"
        variant="destructive"
        disabled={pending}
        onClick={() => {
          if (confirm(`Delete all ${ids.length} stuck videos? This can't be undone.`)) run("trash");
        }}
      >
        <Trash2 /> Trash all
      </Button>
    </div>
  );
}

export function StuckList({ videos, now }: { videos: StuckRow[]; now: string }) {
  const at = new Date(now);
  if (videos.length === 0) return <p className="text-sm text-muted-foreground">Nothing is stuck. Every video is either moving or on YouTube.</p>;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {videos.length} stuck video{videos.length === 1 ? "" : "s"}
        </p>
        <BulkActions ids={videos.map((v) => v.id)} />
      </div>
      {videos.map((v) => (
        <Card key={v.id}>
          <CardContent className="flex flex-wrap items-center gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/projects/${v.id}`} className="truncate font-medium hover:underline">
                  {v.title}
                </Link>
                <Badge variant={v.stage === "failed" ? "destructive" : "secondary"}>{STAGE_LABEL[v.stage] ?? v.stage}</Badge>
                {v.autopilot ? <Badge variant="outline">auto</Badge> : null}
              </div>
              <div className="mt-1 text-sm text-muted-foreground">{v.reason}</div>
              <div className="mt-1 text-xs text-muted-foreground">
                {v.channel.name} · last change {timeAgo(new Date(v.stuckSince), at)}
                {v.scheduledFor ? ` · slot ${new Date(v.scheduledFor).toLocaleString()}` : ""}
                {v.autoTrashAt ? ` · auto-trash ${timeAgo(new Date(v.autoTrashAt), at)}` : ""}
              </div>
            </div>
            <RowActions id={v.id} title={v.title} />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
