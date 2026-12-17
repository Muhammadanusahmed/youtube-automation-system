import { migrationStatements } from "./ensureSchema";
import { prisma } from "./prisma";
import { REAL_FOOTAGE_CHECKSUM, REAL_FOOTAGE_SQL } from "./realFootageSql";

/**
 * Self-applying migration for real footage and quality (scene plans, clip history, sound, quality
 * gate). Every statement is idempotent, so it is harmless on a database that already has it. It
 * runs before the autopilot's first step and the studio's first page, so a deploy without
 * `prisma migrate deploy` doesn't break on the new columns.
 */

export const REAL_FOOTAGE_MIGRATION = "20261217100000_real_footage_quality";

type Db = Pick<typeof prisma, "$queryRawUnsafe" | "$executeRawUnsafe">;

export async function applyRealFootageMigration(db: Db = prisma): Promise<boolean> {
  const [{ applied }] = await db.$queryRawUnsafe<Array<{ applied: boolean }>>(
    `SELECT to_regclass('public."ClipUsage"') IS NOT NULL
        AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Scene' AND column_name = 'sfxCredit') AS "applied"`,
  );
  // One statement per call: the Supabase transaction pooler rejects multi-statement queries.
  if (!applied) for (const statement of migrationStatements(REAL_FOOTAGE_SQL)) await db.$executeRawUnsafe(statement);
  const [{ tracked }] = await db.$queryRawUnsafe<Array<{ tracked: boolean }>>(`SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS "tracked"`);
  if (tracked) {
    await db.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
       SELECT gen_random_uuid()::text, $1::varchar, now(), $2::varchar, NULL, NULL, now(), 1
       WHERE NOT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = $2::varchar)`,
      REAL_FOOTAGE_CHECKSUM,
      REAL_FOOTAGE_MIGRATION,
    );
  }
  return !applied;
}

let ready: Promise<unknown> | null = null;

/** Make sure the real-footage columns and table exist; cheap after the first call in an instance. */
export function ensureFootageSchema(): Promise<unknown> {
  if (!process.env.DATABASE_URL) return Promise.resolve(false); // builds and unit tests
  ready ??= applyRealFootageMigration().catch((error) => {
    ready = null; // try again on the next request
    throw error;
  });
  return ready;
}
