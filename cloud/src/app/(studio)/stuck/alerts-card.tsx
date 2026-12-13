"use client";

import { LoaderCircle, Mail } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { testAlertEmailAction } from "./actions";

export interface AlertProblem {
  key: string;
  title: string;
  fix: string;
}

/** Email alert status: whether email is set up, what the health check sees now, and a test button. */
export function AlertsCard({ configured, problems }: { configured: boolean; problems: AlertProblem[] }) {
  const [pending, start] = useTransition();
  const test = () =>
    start(async () => {
      const result = await testAlertEmailAction();
      if (result.ok) toast.success(result.data.message);
      else toast.error(result.error);
    });
  return (
    <Card className="mb-6">
      <CardContent className="space-y-3 pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Mail className="size-4" />
            <span className="font-medium">Email alerts</span>
            {configured ? <Badge variant="secondary">On</Badge> : <Badge variant="destructive">Off: set RESEND_API_KEY and ALERT_EMAIL in Vercel</Badge>}
          </div>
          <Button size="sm" variant="outline" disabled={pending || !configured} onClick={test}>
            {pending ? <LoaderCircle className="size-4 animate-spin" /> : <Mail className="size-4" />}
            Send test email
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          Checked every hour by the autopilot and once a day by Vercel, even if GitHub Actions stops. Each problem is emailed once a day until it is fixed.
        </p>
        {problems.length ? (
          <ul className="space-y-2 text-sm">
            {problems.map((p) => (
              <li key={p.key}>
                <span className="font-medium text-destructive">{p.title}.</span> <span className="text-muted-foreground">{p.fix}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm">No problems right now.</p>
        )}
      </CardContent>
    </Card>
  );
}
