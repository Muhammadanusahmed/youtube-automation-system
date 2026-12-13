import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  channel: { findUnique: vi.fn() },
  clipCreator: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ensureSchema", () => ({ ensureCreatorSchema: vi.fn(async () => undefined) }));
const research = vi.hoisted(() => ({ resolveYouTubeChannel: vi.fn() }));
vi.mock("./videoResearch", () => research);

import { addCreator, creditFor, requireClipPermission } from "./clipCreators";

const OURS = "UCC2QiwSa-7TcFclJLn3ICoA";
const THEIRS = "UCabcdefghijklmnopqrstuv";

beforeEach(() => {
  vi.clearAllMocks();
  db.channel.findUnique.mockResolvedValue({ id: "c1", name: "Decibel Player", youtubeChannelId: OURS });
});

describe("requireClipPermission", () => {
  it("allows the channel's own videos without a creator", async () => {
    expect(await requireClipPermission("c1", { channelId: OURS, channel: "Decibel Player" })).toBeNull();
    expect(db.clipCreator.findUnique).not.toHaveBeenCalled();
  });

  it("allows an active approved creator", async () => {
    db.clipCreator.findUnique.mockResolvedValue({ id: "k1", active: true });
    expect(await requireClipPermission("c1", { channelId: THEIRS, channel: "GTA Guy" })).toMatchObject({ id: "k1" });
  });

  it("refuses unknown and paused creators, naming who it is", async () => {
    db.clipCreator.findUnique.mockResolvedValue(null);
    await expect(requireClipPermission("c1", { channelId: THEIRS, channel: "GTA Guy" })).rejects.toThrow("GTA Guy, who isn't on Decibel Player's allowed creators list");
    db.clipCreator.findUnique.mockResolvedValue({ id: "k1", active: false });
    await expect(requireClipPermission("c1", { channelId: THEIRS, channel: "GTA Guy" })).rejects.toThrow("(paused)");
  });

  it("refuses when YouTube doesn't say who uploaded it", async () => {
    await expect(requireClipPermission("c1", { channelId: null, channel: "" })).rejects.toThrow("another channel");
  });
});

describe("addCreator", () => {
  const input = { channelId: "c1", link: "@gtaguy", permissionProof: "https://x.com/gtaguy/status/1 says clip freely" };

  it("resolves the channel and stores the permission record", async () => {
    research.resolveYouTubeChannel.mockResolvedValue({ id: THEIRS, title: "GTA Guy", handle: "@gtaguy", url: "https://www.youtube.com/@gtaguy" });
    db.clipCreator.findUnique.mockResolvedValue(null);
    db.clipCreator.create.mockImplementation(async ({ data }: { data: object }) => data);
    const created = await addCreator({ ...input, permissionDate: "2026-12-01", terms: "credit in description" });
    expect(created).toMatchObject({ channelId: "c1", youtubeChannelId: THEIRS, name: "GTA Guy", terms: "credit in description", autoClip: false });
    expect((created as unknown as { permissionDate: Date }).permissionDate.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("refuses the channel itself, duplicates and a missing proof", async () => {
    research.resolveYouTubeChannel.mockResolvedValue({ id: OURS, title: "Decibel Player", handle: null, url: "u" });
    await expect(addCreator(input)).rejects.toThrow("channel itself");
    research.resolveYouTubeChannel.mockResolvedValue({ id: THEIRS, title: "GTA Guy", handle: null, url: "u" });
    db.clipCreator.findUnique.mockResolvedValue({ id: "k1" });
    await expect(addCreator(input)).rejects.toThrow("already on");
    await expect(addCreator({ ...input, permissionProof: "" })).rejects.toThrow();
  });
});

it("creditFor prefers the creator's own credit line", () => {
  expect(creditFor({ name: "A", url: "u", creditLine: "  Thanks A!  " })).toBe("Thanks A!");
  expect(creditFor({ name: "A", url: "u", creditLine: null })).toBe("Credit: A (u). Clipped with the creator's permission.");
});
