import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import type { Audience, AudienceShare } from "@/services/monetization";
import { prisma } from "@/lib/prisma";
import { cn } from "@/lib/utils";
import { loadChannelInsights, type InsightGroup } from "@/services/insights";

export const metadata: Metadata = { title: "Insights" };
export const dynamic = "force-dynamic";

function GroupTable({ title, groups, hint }: { title: string; groups: InsightGroup[]; hint: string }) {
  return (
    <Card>
      <CardContent className="grid gap-3">
        <div>
          <h2 className="font-semibold">{title}</h2>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
        {groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not enough videos older than 2 days yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1 font-normal"></th>
                <th className="py-1 text-right font-normal">videos</th>
                <th className="py-1 text-right font-normal">views/day</th>
                <th className="py-1 text-right font-normal">watched</th>
                <th className="py-1 text-right font-normal">subs</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g, i) => (
                <tr key={g.key} className="border-t border-white/5">
                  <td className={cn("py-1.5", i === 0 && "font-medium text-emerald-400")}>{g.key}</td>
                  <td className="py-1.5 text-right">{g.videos}</td>
                  <td className="py-1.5 text-right">{g.avgViewsPerDay}</td>
                  <td className="py-1.5 text-right">{g.avgViewedPct === null ? "–" : `${g.avgViewedPct}%`}</td>
                  <td className="py-1.5 text-right">{g.subsGained || "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}

function ShareList({ title, shares, hint }: { title: string; shares: AudienceShare[]; hint: string }) {
  return (
    <div className="grid content-start gap-1.5">
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {shares.length === 0 ? <p className="text-sm text-muted-foreground">No data yet.</p> : null}
      {shares.map((s) => (
        <div key={s.key} className="grid gap-0.5 text-sm">
          <div className="flex justify-between">
            <span>{s.label}</span>
            <span className="text-muted-foreground">{s.pct}%</span>
          </div>
          <div className="h-1.5 rounded bg-white/5">
            <div className="h-1.5 rounded bg-primary" style={{ width: `${Math.min(100, s.pct)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Who watches and how they find the channel: the parts of YouTube Studio's analytics that steer what to make. */
function AudienceCard({ audience }: { audience: Audience }) {
  return (
    <Card>
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">Audience, last 28 days</h2>
          {audience.usPct !== null ? (
            <span className="text-sm">
              Views from the US: <span className={audience.usPct >= 40 ? "text-emerald-400" : "text-amber-400"}>{audience.usPct}%</span>
            </span>
          ) : null}
        </div>
        <div className="grid gap-6 md:grid-cols-3">
          <ShareList title="How viewers find you" shares={audience.trafficSources} hint="Shorts feed high = YouTube is pushing you. Search high = titles match what people look for." />
          <ShareList title="Countries" shares={audience.countries} hint="US views are worth the most; the writer aims topics at US viewers." />
          <ShareList title="Ages" shares={audience.ages} hint="Viewers who were signed in." />
        </div>
      </CardContent>
    </Card>
  );
}

export default async function InsightsPage({ searchParams }: { searchParams: Promise<{ channel?: string }> }) {
  const { channel: wanted } = await searchParams;
  const channels = await prisma.channel.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, oauthRefreshTokenEnc: true } });
  const current = channels.find((c) => c.id === wanted) ?? channels.find((c) => c.oauthRefreshTokenEnc) ?? channels[0];
  const data = current ? await loadChannelInsights(current.id) : null;
  const ranked = data ? [...data.videos].filter((v) => v.mature).sort((a, b) => b.viewsPerDay - a.viewsPerDay) : [];
  const fresh = data ? data.videos.filter((v) => !v.mature) : [];

  return (
    <>
      <PageHeader
        title="Insights"
        description="What's working: views per day since each video went live, how much of it people watch, and the subscribers it brought, by source and by length. The autopilot clips more from the creators that win here."
      />
      <div className="mb-6 flex flex-wrap gap-2">
        {channels.map((c) => (
          <Link key={c.id} href={`/insights?channel=${c.id}`}>
            <Badge variant={c.id === current?.id ? "default" : "outline"}>{c.name}</Badge>
          </Link>
        ))}
      </div>
      {!data ? (
        <p className="text-sm text-muted-foreground">No channels yet.</p>
      ) : (
        <div className="grid gap-6">
          {data.retentionNote ? <p className="text-sm text-amber-400">{data.retentionNote}</p> : null}
          {data.audience ? <AudienceCard audience={data.audience} /> : null}
          <div className="grid gap-6 lg:grid-cols-2">
            <GroupTable title="By source" groups={data.bySource} hint="Each clip creator, and the AI-made videos. Top row is what to make more of." />
            <GroupTable title="By length" groups={data.byLength} hint="Which video lengths hold viewers and get pushed." />
          </div>
          <Card>
            <CardContent className="grid gap-2">
              <h2 className="font-semibold">Every video, best first</h2>
              {ranked.length === 0 ? <p className="text-sm text-muted-foreground">No video is 2 days old yet.</p> : null}
              {ranked.map((v, i) => (
                <div key={v.id} className="flex flex-wrap items-center gap-3 border-t border-white/5 pt-2 text-sm">
                  <span className="w-6 text-right text-muted-foreground">{i + 1}</span>
                  <a href={`https://youtu.be/${v.youtubeVideoId}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:underline">
                    {v.title}
                  </a>
                  <Badge variant="outline">{v.source}</Badge>
                  <span className="w-24 text-right">{v.viewsPerDay} /day</span>
                  <span className="w-20 text-right text-muted-foreground">{v.views} views</span>
                  <span className="w-16 text-right text-muted-foreground">{v.avgViewedPct === null ? "–" : `${v.avgViewedPct}%`}</span>
                </div>
              ))}
              {fresh.length ? <p className="pt-2 text-xs text-muted-foreground">{fresh.length} newer video{fresh.length === 1 ? "" : "s"} still finding an audience (under 2 days live).</p> : null}
            </CardContent>
          </Card>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardContent className="grid gap-2">
                <h2 className="font-semibold">Lessons the writer applies</h2>
                <p className="whitespace-pre-wrap text-sm text-muted-foreground">{data.channel.performanceNotes || "Appears once 3 videos are 2 days old (refreshed daily)."}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="grid gap-2">
                <h2 className="font-semibold">Growth strategy</h2>
                <p className="whitespace-pre-wrap text-sm text-muted-foreground">{data.channel.mastermindNotes || "Turn on the Growth Lab mastermind on the channel page."}</p>
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
