import { afterEach, describe, expect, it, vi } from "vitest";
import { findStockVisual, searchPixabayVideo, stockConfigured } from "./visualFetcher";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
function stubFetch(...responses: Response[]) {
  const fetchMock = vi.fn<FetchFn>(async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rend = (id: number, w: number, h: number) => ({ url: `https://cdn.pixabay.com/${id}-${w}.mp4`, width: w, height: h, thumbnail: `https://cdn.pixabay.com/${id}.jpg` });
const clip = (id: number, duration: number, w: number, h: number) => ({
  id,
  pageURL: `https://pixabay.com/videos/${id}/`,
  duration,
  user: `User ${id}`,
  videos: { large: rend(id, w * 2, h * 2), medium: rend(id, w, h), small: rend(id, Math.round(w / 2), Math.round(h / 2)) },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Pixabay stock videos", () => {
  it("prefers a vertical clip long enough for the scene, at about 1080p", async () => {
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    const fetchMock = stubFetch(json({ hits: [clip(1, 30, 1920, 1080), clip(2, 3, 1080, 1920), clip(3, 12, 1080, 1920)] }));
    const result = await searchPixabayVideo("neon city night", { orientation: "portrait", minDurationSeconds: 8 });
    expect(result).toMatchObject({ kind: "video", pexelsId: 3, url: "https://cdn.pixabay.com/3-1080.mp4", credit: "User 3", durationSeconds: 12 });
    expect(fetchMock.mock.calls[0][0]).toContain("https://pixabay.com/api/videos/?key=pb-key&safesearch=true&per_page=30&q=neon+city+night");
  });

  it("crops a wide clip when no vertical one exists", async () => {
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    stubFetch(json({ hits: [clip(1, 30, 1920, 1080)] }));
    expect((await searchPixabayVideo("car", { orientation: "portrait" }))?.pexelsId).toBe(1);
  });
});

describe("findStockVisual", () => {
  it("uses Pixabay when Pexels has no key", async () => {
    vi.stubEnv("PEXELS_API_KEY", "");
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    expect(stockConfigured()).toBe(true);
    stubFetch(json({ hits: [clip(7, 10, 1080, 1920)] }));
    expect((await findStockVisual("police chase", { orientation: "portrait" }))?.url).toBe("https://cdn.pixabay.com/7-1080.mp4");
  });

  it("falls back to Pixabay when Pexels refuses", async () => {
    vi.stubEnv("PEXELS_API_KEY", "px-key");
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    stubFetch(json({}, 429), json({ hits: [clip(8, 10, 1080, 1920)] }));
    expect((await findStockVisual("police chase", { orientation: "portrait" }))?.pexelsId).toBe(8);
  });

  it("falls back to a Pixabay photo, and says when no library is set up", async () => {
    vi.stubEnv("PEXELS_API_KEY", "");
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    stubFetch(json({ hits: [] }), json({ hits: [{ id: 9, pageURL: "p", user: "Ana", largeImageURL: "https://cdn.pixabay.com/9.jpg", webformatURL: "w.jpg", imageWidth: 1280, imageHeight: 1920 }] }));
    expect(await findStockVisual("palm trees", { orientation: "portrait" })).toMatchObject({ kind: "photo", url: "https://cdn.pixabay.com/9.jpg", credit: "Ana" });

    vi.stubEnv("PIXABAY_API_KEY", "");
    expect(stockConfigured()).toBe(false);
    await expect(findStockVisual("x", { orientation: "portrait" })).rejects.toThrow(/PIXABAY_API_KEY/);
  });

  it("never returns a photo when asked for video only", async () => {
    vi.stubEnv("PEXELS_API_KEY", "");
    vi.stubEnv("PIXABAY_API_KEY", "pb-key");
    const fetchMock = stubFetch(json({ hits: [] }));
    expect(await findStockVisual("palm trees", { orientation: "portrait", videoOnly: true })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
