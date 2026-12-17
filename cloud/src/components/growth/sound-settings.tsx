"use client";

import { Music, Save, Speech, Volume2, LoaderCircle } from "lucide-react";
import { useState, useTransition, type ReactNode } from "react";
import { toast } from "sonner";
import { saveSoundSettingsAction } from "@/app/(studio)/growth-lab/actions";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/form-controls";
import { cn } from "@/lib/utils";

/** Per channel: two voices (optional), sound effects matched to the clips, and ducked music. */
export function SoundSettings({
  channelId,
  initial,
}: {
  channelId: string;
  initial: { multiVoice: boolean; secondVoice: string | null; soundEffects: boolean; backgroundMusic: boolean };
}) {
  const [multi, setMulti] = useState(initial.multiVoice);
  const [second, setSecond] = useState(initial.secondVoice ?? "");
  const [sfx, setSfx] = useState(initial.soundEffects);
  const [music, setMusic] = useState(initial.backgroundMusic);
  const [saving, startSave] = useTransition();
  const dirty = multi !== initial.multiVoice || second !== (initial.secondVoice ?? "") || sfx !== initial.soundEffects || music !== initial.backgroundMusic;

  const save = () =>
    startSave(async () => {
      const result = await saveSoundSettingsAction(channelId, { multiVoice: multi, secondVoice: second.trim() || null, soundEffects: sfx, backgroundMusic: music });
      if (result.ok) toast.success("Saved. New videos use these sound settings.");
      else toast.error(result.error);
    });

  return (
    <div className="grid gap-4">
      <Toggle on={sfx} onClick={() => setSfx(!sfx)} icon={<Volume2 className="size-4" />} title="Sound effects that match the clip">
        The clip&apos;s own sound is used first. Without it, Gemini names what is on screen, finds that exact sound (CC0 / CC BY on Freesound,
        needs FREESOUND_API_KEY) and listens to it before it is used. No match, no effect.
      </Toggle>
      <Toggle on={music} onClick={() => setMusic(!music)} icon={<Music className="size-4" />} title="Background music, quieter while the voice speaks">
        A track for the mood the script picks, from Coverr (COVERR_API_KEY) or Freesound.
      </Toggle>
      <Toggle on={multi} onClick={() => setMulti(!multi)} icon={<Speech className="size-4" />} title="Two voices when the story needs them">
        Off by default. When on, lines the script gives to a second speaker (a quote, a second character) use the voice below.
      </Toggle>
      {multi ? (
        <div className="grid gap-1.5">
          <Label htmlFor="second-voice">Second voice</Label>
          <Input id="second-voice" value={second} onChange={(e) => setSecond(e.target.value)} placeholder="en-US-GuyNeural or gemini:Charon" />
          <FieldHint>Any voice name the channel&apos;s main voice field accepts.</FieldHint>
        </div>
      ) : null}
      <div>
        <Button onClick={save} disabled={!dirty || saving} size="sm">
          {saving ? <LoaderCircle className="size-4 animate-spin" /> : <Save className="size-4" />} Save sound settings
        </Button>
      </div>
    </div>
  );
}

function Toggle({ on, onClick, icon, title, children }: { on: boolean; onClick: () => void; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn("flex items-center gap-3 rounded-2xl border p-3 text-left transition-colors", on ? "border-primary/40 bg-primary/[0.07]" : "bg-white/[0.02]")}
    >
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-xl", on ? "bg-brand text-white" : "bg-white/5 text-muted-foreground")}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">{children}</span>
      </span>
      <span className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", on ? "bg-primary" : "bg-white/15")} aria-hidden>
        <span className={cn("absolute top-0.5 size-4 rounded-full bg-white transition-all", on ? "left-[18px]" : "left-0.5")} />
      </span>
    </button>
  );
}
