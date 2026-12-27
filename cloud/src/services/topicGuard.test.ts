import { describe, expect, it } from "vitest";
import { parseTopic } from "./topicPlanner";
import { subjectWords, tiredWordsIn, topicGuard } from "./topicGuard";

const NOW = new Date("2026-12-27T09:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const v = (title: string, created: number, views: number | null = null, published: number | null = null) => ({
  topic: title,
  title,
  createdAt: daysAgo(created),
  publishedAt: published === null ? null : daysAgo(published),
  viewCount: views,
});

describe("subjectWords", () => {
  it("keeps the subject, not the niche or filler", () => {
    expect(subjectWords("GTA 6 Water Physics: Why Boats Handle Totally Different", new Set(["gta"]))).toEqual(["water", "physic", "boat", "handle", "totally", "different"]);
  });
});

describe("topicGuard", () => {
  it("bans a subject made 3 times in two weeks", () => {
    const g = topicGuard([v("GTA 6 water physics vs GTA 5", 1), v("GTA 6 Water Physics: boats", 3), v("GTA 6 ocean water simulation", 6), v("GTA 6 police AI", 2)], "GTA 6", NOW);
    expect(g.tired).toContain("water");
    expect(g.tired).not.toContain("police");
  });

  it("bans subjects viewers skipped, but never a winner's", () => {
    const videos = [
      v("GTA 6 Police AI upgrade", 10, 900, 9),
      v("GTA 6 map size", 11, 300, 10),
      v("GTA 6 NPC crowd", 12, 200, 11),
      v("GTA 6 cars list", 13, 180, 12),
      v("GTA 6 water physics", 20, 40, 19),
      v("GTA 6 water waves", 21, 30, 20),
      v("GTA 6 police chases", 22, 50, 21),
    ];
    const g = topicGuard(videos, "GTA 6", NOW);
    expect(g.tired).toContain("water");
    expect(g.tired).not.toContain("police");
    expect(g.winners[0]).toBe("GTA 6 Police AI upgrade");
  });

  it("makes every 5th video an experiment", () => {
    expect(topicGuard([1, 2, 3, 4].map((i) => v(`t${i}`, i)), "GTA 6", NOW).experiment).toBe(true);
    expect(topicGuard([1, 2, 3].map((i) => v(`t${i}`, i)), "GTA 6", NOW).experiment).toBe(false);
  });
});

describe("parseTopic with the guard", () => {
  it("refuses a topic on a banned subject", () => {
    const text = JSON.stringify({ topic: "GTA 6 Water Physics: Rivers Explained", angle: "a" });
    expect(tiredWordsIn("GTA 6 Water Physics", ["water"], "GTA 6")).toEqual(["water"]);
    expect(() => parseTopic(text, [], { tiredWords: ["water"], niche: "GTA 6" })).toThrow(/overdone subject \(water\)/);
    expect(parseTopic(text, [], { tiredWords: ["police"], niche: "GTA 6" })).toBe("GTA 6 Water Physics: Rivers Explained");
  });
});
