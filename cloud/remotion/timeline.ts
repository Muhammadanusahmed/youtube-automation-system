/**
 * Timeline maths shared by the Remotion composition, the render worker and (later) the
 * studio's <Player> preview. Keep this file free of React, Node and app imports.
 */

export const COMPOSITION_ID = "LumenVideo";
export const FPS = 30;
/** Breathing room after each narration line so cuts don't feel clipped. */
export const SCENE_TAIL_SECONDS = 0.25;

export type VideoFormat = "SHORT" | "LONG_FORM";

export type CaptionWord = {
  word: string;
  startMs: number;
  endMs: number;
};

export type VideoScene = {
  /** Absolute URL or a file name inside the bundle's public dir. Null only in studio previews. */
  audioSrc: string | null;
  imageSrc: string | null;
  videoSrc: string | null;
  /** Length of the B-roll clip, so short clips can loop. Unknown in previews. */
  videoDurationSeconds: number | null;
  durationSeconds: number;
  words: CaptionWord[];
  /** Play the clip's own sound quietly under the voice. */
  clipAudio?: boolean;
  /** Where in the clip to start (long archive films skip their titles). */
  videoStartSeconds?: number | null;
  /** A sound effect matched to what the clip shows, played quietly under the voice. */
  sfxSrc?: string | null;
  /** Camera move for the scene. */
  edit?: EditMove | null;
  /** A few words that pop up on screen. */
  onScreenText?: string | null;
  /** Words the captions highlight. */
  emphasis?: string[];
};

export type EditMove = "none" | "zoom_in" | "zoom_out" | "slow_motion" | "speed_up" | "shake";

/** A channel's branding: a frame around every scene, an intro card and a subscribe outro. */
export type VideoBrand = {
  name: string;
  /** Accent colour, CSS. */
  color: string;
  /** The channel's profile picture, if it has one. */
  avatarSrc: string | null;
  /** Outro call to action. */
  cta: string;
};

export type LumenVideoProps = {
  format: VideoFormat;
  scenes: VideoScene[];
  captions: boolean;
  brand?: VideoBrand | null;
  /** Background music, ducked under the narration. */
  musicSrc?: string | null;
  /** Thumbnail render: this text over the frame, no captions or branding. */
  thumbnailText?: string | null;
};

/** Mix levels (0-1). The voice stays at full volume. */
export const MIX = { clipAudio: 0.22, sfx: 0.28, musicUnderVoice: 0.07, musicAlone: 0.2 };

/** Playback speed of a scene's clip for its camera move. */
export function playbackRateFor(edit: EditMove | null | undefined): number {
  return edit === "slow_motion" ? 0.6 : edit === "speed_up" ? 1.5 : 1;
}

/**
 * Background music volume for every frame of the video: low while someone speaks, up in the
 * pauses, intro and outro, with a short ramp so the level never jumps.
 */
export function duckingCurve(scenes: Pick<VideoScene, "durationSeconds" | "words">[], offsetFrames: number, total: number): number[] {
  const speaking = new Uint8Array(Math.max(0, total));
  const slots = sceneSlots(scenes);
  scenes.forEach((scene, i) => {
    const start = offsetFrames + slots[i].from;
    const ranges = scene.words.length ? scene.words.map((w) => [w.startMs, w.endMs]) : [[0, scene.durationSeconds * 1000]];
    for (const [a, b] of ranges) {
      const from = Math.max(0, start + Math.floor(((a - 150) / 1000) * FPS));
      const to = Math.min(total, start + Math.ceil(((b + 250) / 1000) * FPS));
      for (let f = from; f < to; f++) speaking[f] = 1;
    }
  });
  const RAMP = 8;
  const out: number[] = new Array(total);
  // Running average over a window of 2*RAMP+1 frames smooths the steps into ramps.
  let sum = 0;
  for (let f = -RAMP; f < total + RAMP; f++) {
    const enter = f + RAMP;
    if (enter >= 0 && enter < total) sum += speaking[enter];
    const leave = f - RAMP - 1;
    if (leave >= 0 && leave < total) sum -= speaking[leave];
    if (f >= 0 && f < total) {
      const share = sum / (2 * RAMP + 1);
      out[f] = MIX.musicAlone + (MIX.musicUnderVoice - MIX.musicAlone) * share;
    }
  }
  return out;
}

/** Whole words, case and punctuation ignored, for caption emphasis. */
export function isEmphasized(word: string, emphasis: string[] | undefined): boolean {
  if (!emphasis?.length) return false;
  const bare = word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return bare.length > 0 && emphasis.some((e) => e.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") === bare);
}

export const INTRO_FRAMES = 45; // 1.5 s
export const OUTRO_FRAMES = 90; // 3 s

export function dimensionsFor(format: VideoFormat): { width: number; height: number } {
  return format === "SHORT" ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
}

export function sceneFrames(durationSeconds: number): number {
  return Math.max(1, Math.ceil((durationSeconds + SCENE_TAIL_SECONDS) * FPS));
}

/** Where each scene sits on the timeline, in frames. */
export function sceneSlots(scenes: Pick<VideoScene, "durationSeconds">[]): Array<{ from: number; durationInFrames: number }> {
  const slots: Array<{ from: number; durationInFrames: number }> = [];
  for (const scene of scenes) {
    const previous = slots.at(-1);
    slots.push({ from: previous ? previous.from + previous.durationInFrames : 0, durationInFrames: sceneFrames(scene.durationSeconds) });
  }
  return slots;
}

export function totalFrames(scenes: Pick<VideoScene, "durationSeconds">[], brand?: VideoBrand | null): number {
  const body = scenes.reduce((sum, scene) => sum + sceneFrames(scene.durationSeconds), 0);
  return Math.max(1, body + (brand ? INTRO_FRAMES + OUTRO_FRAMES : 0));
}

export type CaptionPage = {
  startMs: number;
  endMs: number;
  words: CaptionWord[];
};

/**
 * Group word timings into short on-screen pages: at most `maxWords` words, breaking early at
 * sentence ends and pauses. A page lingers up to 400ms after its last word (never overlapping
 * the next page), which avoids flicker between quick pages.
 */
export function paginateCaptions(words: CaptionWord[], maxWords: number): CaptionPage[] {
  const pages: CaptionPage[] = [];
  let current: CaptionWord[] = [];

  const flush = () => {
    if (current.length === 0) return;
    pages.push({ startMs: current[0].startMs, endMs: current[current.length - 1].endMs, words: current });
    current = [];
  };

  words.forEach((word, i) => {
    const previous = words[i - 1];
    if (previous && word.startMs - previous.endMs > 600) flush();
    current.push(word);
    if (current.length >= maxWords || /[.!?।]$/.test(word.word)) flush();
  });
  flush();

  return pages.map((page, i) => ({
    ...page,
    endMs: Math.max(page.endMs, Math.min(pages[i + 1]?.startMs ?? page.endMs + 400, page.endMs + 400)),
  }));
}
