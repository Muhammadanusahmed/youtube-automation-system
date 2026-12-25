import { describe, expect, it } from "vitest";
import { downloadArgs, fillFilter, readFootageWorkerConfig } from "./runFootage";

const SPEC = { videoId: "aaaaaaaaaaa", start: 10, end: 14.5, focusX: 0.25, credit: "x", license: "cc-by" as const };

describe("fillFilter", () => {
  it("crops landscape footage to a vertical frame around the subject", () => {
    expect(fillFilter({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, 0.25)).toBe("crop=606:1080:177:0,scale=1080:1920,setsar=1,fps=30");
  });

  it("keeps the crop inside the picture", () => {
    expect(fillFilter({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, 0)).toMatch(/^crop=606:1080:0:0,/);
    expect(fillFilter({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, 1)).toMatch(/^crop=606:1080:1314:0,/);
  });

  it("trims top and bottom when the source is taller than the frame", () => {
    expect(fillFilter({ width: 1080, height: 1920 }, { width: 1920, height: 1080 }, 0.5)).toBe("crop=1080:606:0:(ih-606)/2,scale=1920:1080,setsar=1,fps=30");
  });
});

describe("downloadArgs", () => {
  it("downloads only the planned section, with a second of padding", () => {
    const args = downloadArgs(SPEC, "/tmp/a.mp4");
    expect(args).toContain("*9.00-15.50");
    expect(args.at(-1)).toBe("https://www.youtube.com/watch?v=aaaaaaaaaaa");
    expect(args).not.toContain("--cookies");
  });

  it("passes YouTube cookies when there are some", () => {
    expect(downloadArgs({ ...SPEC, start: 0.5 }, "/tmp/a.mp4", "/tmp/c.txt")).toEqual(expect.arrayContaining(["*0.00-15.50", "--cookies", "/tmp/c.txt"]));
  });
});

describe("browser cookies", () => {
  it("reads cookies from the browser instead of a file when set", () => {
    const args = downloadArgs(SPEC, "/tmp/a.mp4", "/tmp/c.txt", "chrome:Profile 2");
    expect(args).toEqual(expect.arrayContaining(["--cookies-from-browser", "chrome:Profile 2"]));
    expect(args).not.toContain("--cookies");
    expect(readFootageWorkerConfig({ APP_URL: "https://a", RENDER_WEBHOOK_SECRET: "s", YOUTUBE_COOKIES_BROWSER: "chrome" }).cookiesBrowser).toBe("chrome");
  });
});

describe("readFootageWorkerConfig", () => {
  it("needs the app's address and the runner secret", () => {
    expect(() => readFootageWorkerConfig({ RENDER_WEBHOOK_SECRET: "s" })).toThrow("APP_URL");
    expect(readFootageWorkerConfig({ APP_URL: "https://app.example/", RENDER_WEBHOOK_SECRET: "s" })).toMatchObject({ appUrl: "https://app.example", secret: "s" });
  });
});
