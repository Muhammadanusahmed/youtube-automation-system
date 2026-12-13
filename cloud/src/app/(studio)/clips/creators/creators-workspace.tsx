"use client";

import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { FieldHint, Input, Label, Select, Switch, Textarea } from "@/components/ui/form-controls";
import { addCreatorAction, deleteCreatorAction, updateCreatorAction } from "./actions";

export interface CreatorRow {
  id: string;
  name: string;
  url: string;
  channelName: string;
  permissionProof: string;
  permissionDate: string | null;
  terms: string | null;
  creditLine: string | null;
  active: boolean;
  autoClip: boolean;
  lastCheckedAt: string | null;
  clipJobs: number;
}

export function CreatorForm({ channels }: { channels: Array<{ id: string; name: string }> }) {
  const [pending, start] = useTransition();
  const [channelId, setChannelId] = useState(channels[0]?.id ?? "");
  const [link, setLink] = useState("");
  const [proof, setProof] = useState("");
  const [date, setDate] = useState("");
  const [terms, setTerms] = useState("");
  const [credit, setCredit] = useState("");
  const [autoClip, setAutoClip] = useState(false);

  const submit = () =>
    start(async () => {
      const result = await addCreatorAction({ channelId, link, permissionProof: proof, permissionDate: date || undefined, terms, creditLine: credit, autoClip });
      if (!result.ok) return void toast.error(result.error);
      toast.success(`${result.data.name} added.`);
      setLink("");
      setProof("");
      setDate("");
      setTerms("");
      setCredit("");
      setAutoClip(false);
    });

  return (
    <Card>
      <CardContent className="grid gap-4">
        <h2 className="font-semibold">Add a creator</h2>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-channel">Our channel</Label>
          <Select id="cr-channel" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-link">Creator&apos;s channel</Label>
          <Input id="cr-link" placeholder="https://www.youtube.com/@creator, @creator or one of their video links" value={link} onChange={(e) => setLink(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-proof">Permission proof</Label>
          <Textarea id="cr-proof" placeholder="Link to their comment, post, email or Discord message saying you may clip their videos, or a screenshot link" value={proof} onChange={(e) => setProof(e.target.value)} />
          <FieldHint>Keep this: it&apos;s what you show YouTube if a clip is ever claimed.</FieldHint>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-date">Permission date</Label>
          <Input id="cr-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-terms">Their conditions (optional)</Label>
          <Textarea id="cr-terms" placeholder="e.g. credit in the description, max 1 clip per video, no music" value={terms} onChange={(e) => setTerms(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cr-credit">Credit line (optional)</Label>
          <Input id="cr-credit" placeholder="Default: Credit: <name> (<link>). Clipped with the creator's permission." value={credit} onChange={(e) => setCredit(e.target.value)} />
        </div>
        <Label>
          <Switch checked={autoClip} onChange={(e) => setAutoClip(e.target.checked)} /> Clip their new videos automatically every day
        </Label>
        <Button disabled={pending || !channelId || !link || !proof} onClick={submit}>
          {pending ? <LoaderCircle className="animate-spin" /> : <Plus />} Add creator
        </Button>
      </CardContent>
    </Card>
  );
}

function CreatorCard({ creator }: { creator: CreatorRow }) {
  const [pending, start] = useTransition();
  const update = (patch: { active?: boolean; autoClip?: boolean }) =>
    start(async () => {
      const result = await updateCreatorAction(creator.id, patch);
      if (!result.ok) toast.error(result.error);
    });
  const proofIsLink = /^https?:\/\/\S+$/.test(creator.permissionProof.trim());
  return (
    <Card className={creator.active ? undefined : "opacity-60"}>
      <CardContent className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <a href={creator.url} target="_blank" rel="noreferrer" className="font-medium hover:underline">
            {creator.name}
          </a>
          <Badge variant="outline">{creator.channelName}</Badge>
          {creator.active ? null : <Badge variant="secondary">paused</Badge>}
          {creator.autoClip ? <Badge>daily auto-clip</Badge> : null}
          <span className="ml-auto text-xs text-muted-foreground">{creator.clipJobs} clip jobs</span>
        </div>
        <div className="text-sm">
          <span className="text-muted-foreground">Permission: </span>
          {proofIsLink ? (
            <a href={creator.permissionProof.trim()} target="_blank" rel="noreferrer" className="break-all underline">
              {creator.permissionProof.trim()}
            </a>
          ) : (
            <span className="whitespace-pre-wrap">{creator.permissionProof}</span>
          )}
          {creator.permissionDate ? <span className="text-muted-foreground"> · {new Date(creator.permissionDate).toLocaleDateString()}</span> : null}
        </div>
        {creator.terms ? (
          <div className="text-sm">
            <span className="text-muted-foreground">Conditions: </span>
            {creator.terms}
          </div>
        ) : null}
        {creator.lastCheckedAt ? <div className="text-xs text-muted-foreground">New uploads last checked {new Date(creator.lastCheckedAt).toLocaleString()}</div> : null}
        <div className="flex flex-wrap items-center gap-4 pt-1">
          <Label>
            <Switch checked={creator.active} disabled={pending} onChange={(e) => update({ active: e.target.checked })} /> Allowed
          </Label>
          <Label>
            <Switch checked={creator.autoClip} disabled={pending || !creator.active} onChange={(e) => update({ autoClip: e.target.checked })} /> Daily auto-clip
          </Label>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={pending}
            onClick={() => {
              if (!confirm(`Remove ${creator.name} and their permission record? Their clips stay.`)) return;
              start(async () => {
                const result = await deleteCreatorAction(creator.id);
                if (!result.ok) toast.error(result.error);
              });
            }}
          >
            <Trash2 /> Remove
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function CreatorList({ creators }: { creators: CreatorRow[] }) {
  if (creators.length === 0) {
    return <p className="text-sm text-muted-foreground">No creators yet. Add the GTA creators who said you may clip their videos, with a link to where they said it.</p>;
  }
  return (
    <div className="grid gap-3">
      {creators.map((c) => (
        <CreatorCard key={c.id} creator={c} />
      ))}
    </div>
  );
}
