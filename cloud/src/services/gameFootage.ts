import { optionalEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import type { FootageSource } from "./footage";
import { listChannelUploads, searchCreativeCommons, type ResearchVideo } from "./videoResearch";

/**
 * Game channels (GTA and the like) live or die on real gameplay on screen: a real ocean under
 * "GTA 6 water physics" makes viewers swipe away in a second. For them the footage comes first:
 *   1. before a topic is picked, find gameplay we may use (CC BY uploads, creators who gave
 *      permission) and hand the list to the topic planner;
 *   2. the planner picks a topic those videos can actually show, and says which ones;
 *   3. the footage planner then cuts every scene from those videos (see footage.ts).
 * Real-world stock clips are only a last resort when the footage worker couldn't deliver in time.
 */

const DAY = 86_400_000;
const GAME_WORDS =
  /\b(gta|grand theft auto|minecraft|fortnite|roblox|call of duty|warzone|valorant|apex legends|elden ring|red dead|cyberpunk|fifa|ea fc|pubg|free fire|gameplay|gaming|video games?)\b/i;

/** A first guess from the channel's niche alone, used until the trend radar has looked at what wins in it. */
export function isGameChannel(niche: string | null | undefined): boolean {
  return GAME_WORDS.test(niche ?? "");
}

/**
 * What the picture of a channel's videos should be, decided per channel from what wins in its niche
 * (the trend radar saves it daily):
 *   game       gameplay of a video game (GTA, Minecraft...): gameplay footage only;
 *   real       real-world camera footage: stock libraries and real clips;
 *   generated  AI-made or animated visuals: generated clips first.
 * VISUAL_WORLD=game|real|generated forces one for every channel; default auto.
 */
export type VisualWorld = "game" | "real" | "generated";
export const VISUAL_WORLDS: VisualWorld[] = ["game", "real", "generated"];
export const WORLD_ACTION = "visualworld";
const WORLD_MAX_AGE_MS = 14 * DAY;

export async function channelWorld(channel: { id: string; niche: string | null }, now: Date = new Date()): Promise<VisualWorld> {
  const forced = optionalEnv("VISUAL_WORLD", "auto").toLowerCase();
  if ((VISUAL_WORLDS as string[]).includes(forced)) return forced as VisualWorld;
  let event: { message: string } | null = null;
  try {
    event = await prisma.autopilotEvent.findFirst({
      where: { channelId: channel.id, action: WORLD_ACTION, createdAt: { gte: new Date(now.getTime() - WORLD_MAX_AGE_MS) } },
      orderBy: { createdAt: "desc" },
      select: { message: true },
    });
  } catch {
    // No saved decision readable: fall back to the niche.
  }
  const saved = event?.message.trim() as VisualWorld | undefined;
  if (saved && VISUAL_WORLDS.includes(saved)) return saved;
  return isGameChannel(channel.niche) ? "game" : "real";
}

export async function isGameWorld(channel: { id: string; niche: string | null }, now?: Date): Promise<boolean> {
  return (await channelWorld(channel, now)) === "game";
}

/** Save the trend radar's decision, only when it changed. */
export async function saveChannelWorld(channelId: string, world: VisualWorld): Promise<void> {
  const last = await prisma.autopilotEvent.findFirst({ where: { channelId, action: WORLD_ACTION }, orderBy: { createdAt: "desc" }, select: { message: true, createdAt: true } });
  if (last?.message === world && Date.now() - last.createdAt.getTime() < 7 * DAY) return;
  await prisma.autopilotEvent.create({ data: { action: WORLD_ACTION, level: "info", message: world, channelId } });
}

const HINT_ACTION = "footagehint";

/** Gameplay we may use, for a game channel's next topic: CC BY uploads of the last 60 days and permitted creators' uploads. */
export async function findGameplayLibrary(channel: { id: string; niche: string; youtubeChannelId: string | null }, now: Date): Promise<FootageSource[]> {
  const creators = await prisma.clipCreator.findMany({ where: { channelId: channel.id, active: true }, take: 4 });
  const permitted: FootageSource[] = [];
  for (const creator of creators) {
    const uploads = await listChannelUploads(creator.youtubeChannelId, 10).catch(() => [] as ResearchVideo[]);
    permitted.push(...uploads.map((video) => ({ video, license: "permission" as const, credit: `${creator.name} (${creator.url})` })));
  }
  const cc = await searchCreativeCommons(`${channel.niche} gameplay`, { publishedAfter: new Date(now.getTime() - 60 * DAY), limit: 25 }).catch(() => [] as ResearchVideo[]);
  const creativeCommons = cc
    .filter((v) => v.channelId !== channel.youtubeChannelId)
    .map((video) => ({ video, license: "cc-by" as const, credit: `${video.channel || "Unknown creator"} (https://www.youtube.com/channel/${video.channelId ?? ""})` }));
  // chooseSources keeps three; the planner gets a wider menu.
  const usable = (s: FootageSource) => (s.video.durationSeconds ?? 0) >= 45 && (s.video.durationSeconds ?? 0) <= 40 * 60;
  const seen = new Set<string>();
  return [...permitted, ...creativeCommons].filter((s) => usable(s) && !seen.has(s.video.id) && seen.add(s.video.id)).slice(0, 12);
}

/** The menu line the topic planner sees for each library video. */
export function footageMenu(library: FootageSource[]): Array<{ number: number; title: string; seconds: number }> {
  return library.map((s, i) => ({ number: i + 1, title: s.video.title, seconds: Math.round(s.video.durationSeconds ?? 0) }));
}

/** Remember which library videos the planner chose for a project, for the footage planner. */
export async function rememberFootage(projectId: string, channelId: string, sources: FootageSource[]): Promise<void> {
  if (!sources.length) return;
  const slim = sources.slice(0, 3).map((s) => ({
    license: s.license,
    credit: s.credit,
    video: { id: s.video.id, title: s.video.title, channel: s.video.channel, channelId: s.video.channelId, durationSeconds: s.video.durationSeconds, tags: s.video.tags.slice(0, 10) },
  }));
  await prisma.autopilotEvent.create({ data: { action: HINT_ACTION, level: "info", message: JSON.stringify(slim), projectId, channelId } });
}

/** The footage the topic planner chose for this project, if any. */
export async function footageHint(projectId: string): Promise<FootageSource[]> {
  const event = await prisma.autopilotEvent.findFirst({ where: { projectId, action: HINT_ACTION }, orderBy: { createdAt: "desc" }, select: { message: true } });
  if (!event) return [];
  try {
    const parsed = JSON.parse(event.message) as Array<{ license: FootageSource["license"]; credit: string; video: Partial<ResearchVideo> & { id: string } }>;
    return parsed.map((s) => ({
      license: s.license,
      credit: s.credit,
      video: {
        id: s.video.id,
        title: s.video.title ?? "",
        channel: s.video.channel ?? "",
        channelId: s.video.channelId ?? null,
        publishedAt: null,
        durationSeconds: s.video.durationSeconds ?? null,
        thumbnail: null,
        views: null,
        likes: null,
        comments: null,
        tags: s.video.tags ?? [],
        description: "",
      },
    }));
  } catch {
    return [];
  }
}

/** Hinted footage first, then the usual topic search, three videos at most. */
export function mergeSources(hinted: FootageSource[], searched: FootageSource[]): FootageSource[] {
  const rest = searched.filter((s) => !hinted.some((h) => h.video.id === s.video.id));
  return [...hinted, ...rest].slice(0, 3);
}
