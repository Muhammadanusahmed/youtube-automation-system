/**
 * Keeps the autopilot from circling one subject. From the channel's recent videos it works out:
 *   - tired subjects: words (beyond the niche itself) that came up in 3+ of the last 14 days'
 *     videos, or in videos that clearly underperformed and never in a winner. A new topic that
 *     uses one of them is refused, so Gemini has to pick something else;
 *   - winning subjects, which the planner is told to build on;
 *   - every 5th video is an experiment: a subject the channel has never covered, to find new hits.
 */

const DAY = 86_400_000;
const STOPWORDS = new Set(
  "the a an and or of to in on for with vs versus how what why when where which who is are was were be it its this that your you we our my from at by as into about new every all can will just than more most really actually finally full exact real secret secrets hidden things thing everything nobody everyone missed".split(
    " ",
  ),
);

export function subjectWords(text: string, nicheWords: Set<string>): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !/^\d+$/.test(w) && !STOPWORDS.has(w) && !nicheWords.has(w))
    // "physics" and "physic", "chases" and "chase": one subject.
    .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  return [...new Set(words)];
}

export interface RecentVideo {
  topic: string;
  title: string | null;
  createdAt?: Date | null;
  publishedAt?: Date | null;
  viewCount?: number | null;
}

export interface TopicGuard {
  /** Words a new topic may not use. */
  tired: string[];
  /** Subjects of the channel's best videos, to build on. */
  winners: string[];
  /** This video should try a subject the channel never covered. */
  experiment: boolean;
}

export function topicGuard(videos: RecentVideo[], niche: string, now: Date = new Date()): TopicGuard {
  const nicheWords = new Set([...subjectWords(niche, new Set()), "gta", "game", "gaming", "grand", "theft", "auto", "video", "short", "shorts"]);
  const words = (v: RecentVideo) => subjectWords(`${v.title ?? ""} ${v.topic}`, nicheWords);

  // Repeated lately.
  const count = new Map<string, number>();
  for (const v of videos.filter((v) => v.createdAt && now.getTime() - v.createdAt.getTime() < 14 * DAY)) for (const w of words(v)) count.set(w, (count.get(w) ?? 0) + 1);
  const tired = new Set([...count].filter(([, n]) => n >= 3).map(([w]) => w));

  // Judged by views: published at least two days ago.
  const judged = videos.filter((v) => v.publishedAt && v.viewCount != null && now.getTime() - v.publishedAt.getTime() >= 2 * DAY);
  const views = judged.map((v) => v.viewCount!).sort((a, b) => a - b);
  const median = views.length ? views[Math.floor(views.length / 2)] : 0;
  const winnerVideos = judged.filter((v) => v.viewCount! >= Math.max(100, median * 2));
  const winnerWords = new Set(winnerVideos.flatMap(words));
  if (judged.length >= 6) {
    const flopCount = new Map<string, number>();
    for (const v of judged.filter((v) => v.viewCount! <= median / 2)) for (const w of words(v)) flopCount.set(w, (flopCount.get(w) ?? 0) + 1);
    for (const [w, n] of flopCount) if (n >= 2 && !winnerWords.has(w)) tired.add(w);
  }
  for (const w of winnerWords) if ((count.get(w) ?? 0) < 4) tired.delete(w); // winners may come back, unless overdone

  return {
    tired: [...tired].sort(),
    winners: winnerVideos.sort((a, b) => b.viewCount! - a.viewCount!).slice(0, 5).map((v) => v.title ?? v.topic),
    experiment: videos.length > 0 && videos.length % 5 === 4,
  };
}

/** The tired words a proposed topic uses. */
export function tiredWordsIn(topic: string, tired: string[], niche: string): string[] {
  const nicheWords = new Set([...subjectWords(niche, new Set()), "gta", "game", "gaming", "grand", "theft", "auto", "video", "short", "shorts"]);
  const have = new Set(subjectWords(topic, nicheWords));
  return tired.filter((w) => have.has(w));
}
