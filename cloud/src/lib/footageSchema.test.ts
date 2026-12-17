import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyRealFootageMigration, REAL_FOOTAGE_MIGRATION } from "./footageSchema";
import { REAL_FOOTAGE_CHECKSUM, REAL_FOOTAGE_SQL } from "./realFootageSql";

const file = path.join(__dirname, "../../prisma/migrations", REAL_FOOTAGE_MIGRATION, "migration.sql");

describe("real footage migration", () => {
  it("matches the Prisma migration file and its checksum", () => {
    const sql = readFileSync(file, "utf8");
    expect(REAL_FOOTAGE_SQL).toBe(sql);
    expect(REAL_FOOTAGE_CHECKSUM).toBe(createHash("sha256").update(sql).digest("hex"));
  });

  it("applies every statement one by one when the columns are missing, then records it", async () => {
    const db = {
      $queryRawUnsafe: vi.fn().mockResolvedValueOnce([{ applied: false }]).mockResolvedValueOnce([{ tracked: true }]),
      $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    };
    expect(await applyRealFootageMigration(db as never)).toBe(true);
    const statements = db.$executeRawUnsafe.mock.calls.map((c) => String(c[0]));
    expect(statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS "ClipUsage"'))).toBe(true);
    expect(statements.every((s) => !s.trim().includes(";\n"))).toBe(true);
    expect(statements.at(-1)).toContain("_prisma_migrations");
  });

  it("only records the migration when it is already there", async () => {
    const db = {
      $queryRawUnsafe: vi.fn().mockResolvedValueOnce([{ applied: true }]).mockResolvedValueOnce([{ tracked: true }]),
      $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    };
    expect(await applyRealFootageMigration(db as never)).toBe(false);
    expect(db.$executeRawUnsafe).toHaveBeenCalledTimes(1);
  });
});
