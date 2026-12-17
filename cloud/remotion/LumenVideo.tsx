import type { CSSProperties } from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  Loop,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { useMemo } from "react";
import {
  FPS,
  INTRO_FRAMES,
  MIX,
  OUTRO_FRAMES,
  duckingCurve,
  isEmphasized,
  paginateCaptions,
  playbackRateFor,
  sceneSlots,
  totalFrames,
  type LumenVideoProps,
  type VideoBrand,
  type VideoFormat,
  type VideoScene,
} from "./timeline";

/** Font family registered by Root.tsx for renders (and by the studio for previews). */
export const CAPTION_FONT_FAMILY = "LumenCaption";

const resolveSrc = (src: string) => (/^(https?:|data:|blob:)/.test(src) ? src : staticFile(src));

const fill: CSSProperties = { width: "100%", height: "100%", objectFit: "cover" };

/** Slow push-in on stills; alternating scenes drift left/right so cuts don't feel repetitive. */
function KenBurns({ src, index }: { src: string; index: number }) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const progress = interpolate(frame, [0, durationInFrames], [0, 1], { extrapolateRight: "clamp" });
  const scale = 1.04 + progress * 0.1;
  const drift = (index % 2 === 0 ? 1 : -1) * progress * 2.5;
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <Img src={resolveSrc(src)} style={{ ...fill, filter: GRADE, transform: `scale(${scale}) translateX(${drift}%)` }} />
    </AbsoluteFill>
  );
}

/** One look for every clip, so footage from different libraries feels like one video. */
const GRADE = "contrast(1.08) saturate(1.12) brightness(0.98)";

/**
 * The scene's camera move: a quick punch-in on every cut, then the planned move (slow zoom in or
 * out, a little shake). Slow motion and speed-up change the clip's playback rate instead.
 */
function useMove(edit: VideoScene["edit"], index: number) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const p = interpolate(frame, [0, durationInFrames], [0, 1], { extrapolateRight: "clamp" });
  const punch = interpolate(frame, [0, 7], [1.08, 1], { extrapolateRight: "clamp" });
  let scale = 1.02;
  let x = 0;
  let y = 0;
  if (edit === "zoom_in") scale = 1.02 + p * 0.14;
  else if (edit === "zoom_out") scale = 1.16 - p * 0.14;
  else if (edit === "shake") {
    scale = 1.08;
    const fade = interpolate(frame, [0, 20], [1, 0.35], { extrapolateRight: "clamp" });
    x = Math.sin(frame * 1.7 + index) * 0.6 * fade;
    y = Math.cos(frame * 2.3 + index) * 0.5 * fade;
  } else {
    // A gentle drift keeps even calm shots alive; alternating sides so cuts don't repeat.
    scale = 1.03 + p * 0.04;
    x = (index % 2 === 0 ? 1 : -1) * p * 1.2;
  }
  return `scale(${(scale * punch).toFixed(4)}) translate(${x.toFixed(3)}%, ${y.toFixed(3)}%)`;
}

function BRoll({ scene, index }: { scene: VideoScene & { videoSrc: string }; index: number }) {
  const { durationInFrames } = useVideoConfig();
  const rate = playbackRateFor(scene.edit);
  const transform = useMove(scene.edit, index);
  const trimBefore = scene.videoStartSeconds ? Math.round(scene.videoStartSeconds * FPS) : undefined;
  const clip = (
    <OffthreadVideo
      src={resolveSrc(scene.videoSrc)}
      muted={!scene.clipAudio}
      volume={MIX.clipAudio}
      playbackRate={rate}
      trimBefore={trimBefore}
      style={{ ...fill, filter: GRADE }}
    />
  );
  const playable = scene.videoDurationSeconds ? scene.videoDurationSeconds - (scene.videoStartSeconds ?? 0) : null;
  const clipFrames = playable && playable > 0 ? Math.floor((playable * FPS) / rate) : null;
  // Loop clips shorter than the narration instead of freezing on their last frame.
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <AbsoluteFill style={{ transform }}>{clipFrames && clipFrames < durationInFrames ? <Loop durationInFrames={clipFrames}>{clip}</Loop> : clip}</AbsoluteFill>
      <Vignette />
    </AbsoluteFill>
  );
}

function Vignette() {
  return <AbsoluteFill style={{ background: "radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(0,0,0,0.45) 100%)", pointerEvents: "none" }} />;
}

/** A few words that pop up near the top for the first seconds of the scene (a date, a name, a number). */
function PopUpText({ text, format }: { text: string; format: VideoFormat }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 12, stiffness: 180 } });
  const out = interpolate(frame, [Math.round(2.6 * fps), Math.round(3 * fps)], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const short = format === "SHORT";
  return (
    <AbsoluteFill style={{ justifyContent: "flex-start", alignItems: "center", paddingTop: short ? "22%" : "8%", opacity: out }}>
      <div
        style={{
          transform: `scale(${0.6 + pop * 0.4}) rotate(${(1 - pop) * -4}deg)`,
          background: "#FFD60A",
          color: "#111",
          fontFamily: `${CAPTION_FONT_FAMILY}, sans-serif`,
          fontWeight: 800,
          fontSize: short ? 78 : 60,
          textTransform: "uppercase",
          padding: short ? "14px 34px" : "10px 28px",
          borderRadius: 14,
          boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
          maxWidth: "86%",
          textAlign: "center",
        }}
      >
        {text}
      </div>
    </AbsoluteFill>
  );
}

const CAPTION_STYLE: Record<VideoFormat, { maxWords: number; box: CSSProperties; text: CSSProperties }> = {
  SHORT: {
    maxWords: 3,
    box: { justifyContent: "flex-end", alignItems: "center", paddingBottom: "30%", paddingInline: 60 },
    text: {
      fontSize: 92,
      lineHeight: 1.1,
      textTransform: "uppercase",
      textAlign: "center",
      WebkitTextStroke: "14px black",
      paintOrder: "stroke fill",
    },
  },
  LONG_FORM: {
    maxWords: 7,
    box: { justifyContent: "flex-end", alignItems: "center", paddingBottom: 70, paddingInline: 160 },
    text: {
      fontSize: 54,
      lineHeight: 1.25,
      textAlign: "center",
      background: "rgba(0,0,0,0.62)",
      borderRadius: 14,
      padding: "10px 24px",
    },
  },
};

function Captions({ scene, format }: { scene: VideoScene; format: VideoFormat }) {
  const frame = useCurrentFrame();
  const style = CAPTION_STYLE[format];
  const nowMs = (frame / FPS) * 1000;
  const page = paginateCaptions(scene.words, style.maxWords).find((p) => nowMs >= p.startMs && nowMs < p.endMs);
  if (!page) return null;

  return (
    <AbsoluteFill style={style.box}>
      <div style={{ ...style.text, fontFamily: `${CAPTION_FONT_FAMILY}, "Noto Sans Tamil", "Noto Sans Devanagari", sans-serif`, fontWeight: 800, color: "white" }}>
        {page.words.map((word, i) => {
          const active = nowMs >= word.startMs && nowMs < word.endMs;
          const strong = isEmphasized(word.word, scene.emphasis);
          return (
            <span
              key={`${word.startMs}-${i}`}
              style={{
                color: strong ? "#FF4D4D" : active ? "#FFD60A" : "white",
                display: "inline-block",
                transform: active ? "scale(1.12)" : "scale(1)",
                fontSize: strong ? "1.12em" : undefined,
              }}
            >
              {word.word}
              {i < page.words.length - 1 ? "\u00A0" : ""}
            </span>
          );
        })}
      </div>
    </AbsoluteFill>
  );
}

function SceneView({ scene, index, format, captions, still }: { scene: VideoScene; index: number; format: VideoFormat; captions: boolean; still?: boolean }) {
  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {scene.videoSrc ? (
        <BRoll scene={{ ...scene, videoSrc: scene.videoSrc }} index={index} />
      ) : scene.imageSrc ? (
        <KenBurns src={scene.imageSrc} index={index} />
      ) : null}
      {!still && scene.audioSrc ? <Audio src={resolveSrc(scene.audioSrc)} /> : null}
      {!still && scene.sfxSrc ? <Audio src={resolveSrc(scene.sfxSrc)} volume={(f) => MIX.sfx * interpolate(f, [0, 6], [0, 1], { extrapolateRight: "clamp" })} /> : null}
      {!still && scene.onScreenText ? <PopUpText text={scene.onScreenText} format={format} /> : null}
      {!still && captions && scene.words.length > 0 ? <Captions scene={scene} format={format} /> : null}
    </AbsoluteFill>
  );
}

/** Big words over the thumbnail frame. */
function ThumbnailText({ text, format }: { text: string; format: VideoFormat }) {
  const short = format === "SHORT";
  return (
    <AbsoluteFill style={{ justifyContent: short ? "center" : "flex-end", alignItems: short ? "center" : "flex-start", padding: short ? 70 : 80, background: "linear-gradient(180deg, rgba(0,0,0,0) 40%, rgba(0,0,0,0.55) 100%)" }}>
      <div
        style={{
          fontFamily: `${CAPTION_FONT_FAMILY}, "Noto Sans Tamil", "Noto Sans Devanagari", sans-serif`,
          fontWeight: 800,
          fontSize: short ? 150 : 140,
          lineHeight: 1.02,
          color: "#FFD60A",
          textTransform: "uppercase",
          WebkitTextStroke: short ? "16px black" : "14px black",
          paintOrder: "stroke fill",
          textAlign: short ? "center" : "left",
          maxWidth: short ? "100%" : "75%",
        }}
      >
        {text}
      </div>
    </AbsoluteFill>
  );
}

/** Music bed for the whole video, ducked under the voice. */
function Music({ src, scenes, offset, total }: { src: string; scenes: VideoScene[]; offset: number; total: number }) {
  const curve = useMemo(() => duckingCurve(scenes, offset, total), [scenes, offset, total]);
  return <Audio src={resolveSrc(src)} loop volume={(f) => curve[Math.min(curve.length - 1, Math.max(0, f))] ?? MIX.musicUnderVoice} />;
}

const brandFont = `${CAPTION_FONT_FAMILY}, "Noto Sans Tamil", "Noto Sans Devanagari", sans-serif`;

function Avatar({ brand, size }: { brand: VideoBrand; size: number }) {
  return brand.avatarSrc ? (
    <Img src={resolveSrc(brand.avatarSrc)} style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", border: `${Math.round(size / 18)}px solid white` }} />
  ) : (
    <div style={{ width: size, height: size, borderRadius: "50%", background: brand.color, border: `${Math.round(size / 18)}px solid white`, display: "grid", placeItems: "center", fontFamily: brandFont, fontWeight: 800, fontSize: size * 0.42, color: "white" }}>
      {brand.name.slice(0, 1).toUpperCase()}
    </div>
  );
}

/** 1.5 s opener: the channel's badge pops in over its colour, then the first scene starts. */
function BrandIntro({ brand, format }: { brand: VideoBrand; format: VideoFormat }) {
  const frame = useCurrentFrame();
  const pop = interpolate(frame, [0, 10, 16], [0.4, 1.12, 1], { extrapolateRight: "clamp" });
  const fade = interpolate(frame, [INTRO_FRAMES - 8, INTRO_FRAMES], [1, 0], { extrapolateLeft: "clamp" });
  const big = format === "SHORT" ? 1 : 0.8;
  return (
    <AbsoluteFill style={{ background: `radial-gradient(circle at 50% 40%, white 0%, ${brand.color} 55%, #ff6b6b 100%)`, opacity: fade, justifyContent: "center", alignItems: "center", gap: 40 * big }}>
      <div style={{ transform: `scale(${pop})` }}>
        <Avatar brand={brand} size={320 * big} />
      </div>
      <div style={{ transform: `scale(${pop})`, fontFamily: brandFont, fontWeight: 800, fontSize: 120 * big, color: "white", WebkitTextStroke: "12px #1d3557", paintOrder: "stroke fill", textAlign: "center" }}>
        {brand.name}
      </div>
    </AbsoluteFill>
  );
}

/** Around every scene: a rounded colour border and the channel badge at the top. */
function BrandFrame({ brand, format }: { brand: VideoBrand; format: VideoFormat }) {
  const edge = format === "SHORT" ? 18 : 14;
  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      <AbsoluteFill style={{ border: `${edge}px solid ${brand.color}`, borderRadius: edge * 3, boxShadow: "inset 0 0 40px rgba(0,0,0,0.35)" }} />
      <div style={{ position: "absolute", top: edge * 3, left: edge * 3, display: "flex", alignItems: "center", gap: 18, padding: "10px 28px 10px 10px", borderRadius: 999, background: "rgba(0,0,0,0.45)" }}>
        <Avatar brand={brand} size={format === "SHORT" ? 96 : 72} />
        <span style={{ fontFamily: brandFont, fontWeight: 800, fontSize: format === "SHORT" ? 46 : 36, color: "white" }}>{brand.name}</span>
      </div>
    </AbsoluteFill>
  );
}

/** 3 s closer: the badge, the name and a pulsing subscribe button. */
function BrandOutro({ brand, format }: { brand: VideoBrand; format: VideoFormat }) {
  const frame = useCurrentFrame();
  const rise = interpolate(frame, [0, 12], [80, 0], { extrapolateRight: "clamp" });
  const pulse = 1 + 0.06 * Math.sin((frame / FPS) * Math.PI * 2);
  const big = format === "SHORT" ? 1 : 0.75;
  return (
    <AbsoluteFill style={{ background: `linear-gradient(160deg, ${brand.color}, #ff6b6b)`, justifyContent: "center", alignItems: "center", gap: 44 * big, transform: `translateY(${rise}px)` }}>
      <Avatar brand={brand} size={260 * big} />
      <div style={{ fontFamily: brandFont, fontWeight: 800, fontSize: 96 * big, color: "white", WebkitTextStroke: "10px #1d3557", paintOrder: "stroke fill", textAlign: "center" }}>{brand.name}</div>
      <div style={{ transform: `scale(${pulse})`, background: "#e63946", color: "white", fontFamily: brandFont, fontWeight: 800, fontSize: 72 * big, padding: `${24 * big}px ${64 * big}px`, borderRadius: 999, boxShadow: "0 12px 30px rgba(0,0,0,0.3)" }}>
        SUBSCRIBE
      </div>
      <div style={{ fontFamily: brandFont, fontWeight: 800, fontSize: 48 * big, color: "white", textAlign: "center", paddingInline: 80 }}>{brand.cta}</div>
    </AbsoluteFill>
  );
}

export function LumenVideo({ format, scenes, captions, brand, musicSrc, thumbnailText }: LumenVideoProps) {
  const slots = sceneSlots(scenes);
  const still = Boolean(thumbnailText);
  const showBrand = brand && !still ? brand : null;
  const offset = showBrand ? INTRO_FRAMES : 0;
  const bodyEnd = offset + (slots.at(-1) ? slots.at(-1)!.from + slots.at(-1)!.durationInFrames : 0);
  const total = totalFrames(scenes, showBrand);
  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {showBrand ? (
        <Sequence from={0} durationInFrames={INTRO_FRAMES}>
          <BrandIntro brand={showBrand} format={format} />
        </Sequence>
      ) : null}
      {scenes.map((scene, index) => (
        <Sequence key={index} from={offset + slots[index].from} durationInFrames={slots[index].durationInFrames} premountFor={FPS}>
          <SceneView scene={scene} index={index} format={format} captions={captions} still={still} />
          {showBrand ? <BrandFrame brand={showBrand} format={format} /> : null}
          {still ? <ThumbnailText text={thumbnailText!} format={format} /> : null}
        </Sequence>
      ))}
      {showBrand ? (
        <Sequence from={bodyEnd} durationInFrames={OUTRO_FRAMES}>
          <BrandOutro brand={showBrand} format={format} />
        </Sequence>
      ) : null}
      {musicSrc && !still ? <Music src={musicSrc} scenes={scenes} offset={offset} total={total} /> : null}
    </AbsoluteFill>
  );
}
