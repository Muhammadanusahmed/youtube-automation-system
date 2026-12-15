import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("./youtube", () => ({ ANALYTICS_SCOPE: "scope", getChannelAccessToken: vi.fn() }));

import { describeAudience, fetchAudience, toShares } from "./monetization";

afterEach(() => vi.unstubAllGlobals());

describe("toShares", () => {
  it("turns views into percentages, biggest first", () => {
    expect(toShares([["a", 25], ["b", 75], ["c", 0]], (k) => k.toUpperCase(), 2)).toEqual([
      { key: "b", label: "B", pct: 75 },
      { key: "a", label: "A", pct: 25 },
    ]);
    expect(toShares([], (k) => k)).toEqual([]);
  });
});

describe("fetchAudience", () => {
  it("reads traffic sources, countries and ages from YouTube Analytics", async () => {
    const fetch = vi.fn(async (url: string) => {
      const dims = new URL(url).searchParams.get("dimensions");
      const rows =
        dims === "insightTrafficSourceType"
          ? [["SHORTS", 800], ["YT_SEARCH", 150], ["SUBSCRIBER", 50]]
          : dims === "country"
            ? [["US", 300], ["IN", 500], ["GB", 200]]
            : [["age18-24", 60], ["age25-34", 40]];
      return new Response(JSON.stringify({ rows }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const audience = await fetchAudience("tok", new Date("2026-12-15T00:00:00Z"));
    expect(audience.trafficSources[0]).toEqual({ key: "SHORTS", label: "Shorts feed", pct: 80 });
    expect(audience.usPct).toBe(30);
    expect(audience.countries.map((c) => c.key)).toEqual(["IN", "US", "GB"]);
    expect(audience.ages).toEqual([
      { key: "age18-24", label: "18–24", pct: 60 },
      { key: "age25-34", label: "25–34", pct: 40 },
    ]);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("startDate")).toBe("2026-11-17");
    expect(describeAudience(audience)).toBe(
      "Where views came from (28 days): Shorts feed 80%, YouTube search 15%, Subscribers 5%. Top countries: IN 50%, US 30%, GB 20%. Viewer ages: 18–24 60%, 25–34 40%.",
    );
  });

  it("has no US share before there are any views", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    expect((await fetchAudience("tok", new Date())).usPct).toBeNull();
  });
});
