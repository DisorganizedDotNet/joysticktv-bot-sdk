import { Database } from "bun:sqlite";
import { getTableColumns, getTableName, type Table } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sdkSchema } from "./schema";

export type SdkDb = BunSQLiteDatabase<typeof sdkSchema>;

/** The SDK's own migrations, shipped next to this file. */
const SDK_MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
/** Where the SDK records which of its migrations ran: its own table, apart from the bot's (Drizzle's default). */
export const SDK_MIGRATIONS_TABLE = "__sdk_migrations";

/**
 * Opens the bot's SQLite file and brings it up to date: the SDK's own tables first, then the bot's migrations if it has
 * any. The two are tracked separately, so upgrading the SDK never means regenerating a bot's migrations.
 */
export function openDb<S extends Record<string, unknown>>(path: string, schema: S, migrationsFolder?: string) {
  const sqlite = new Database(path, { create: true });
  sqlite.run("PRAGMA journal_mode = WAL");
  sqlite.run("PRAGMA busy_timeout = 5000");
  const db = drizzle({ client: sqlite, schema: { ...sdkSchema, ...schema } });
  migrate(db, { migrationsFolder: SDK_MIGRATIONS, migrationsTable: SDK_MIGRATIONS_TABLE });
  assertSdkTables(sqlite, path);
  if (migrationsFolder) migrate(db, { migrationsFolder });
  return db;
}

/**
 * The SDK's tables must have every column its code uses. The first migration adopts tables that already exist, so a
 * database whose tables are older than that migration would otherwise fail later, on some query, with data half written.
 */
function assertSdkTables(sqlite: Database, path: string) {
  for (const table of Object.values(sdkSchema) as Table[]) {
    const name = getTableName(table);
    const have = new Set((sqlite.query(`PRAGMA table_info(\`${name}\`)`).all() as { name: string }[]).map((c) => c.name));
    const missing = Object.values(getTableColumns(table))
      .map((c) => c.name)
      .filter((c) => !have.has(c));
    if (missing.length)
      throw new Error(`${path}: table ${name} is missing ${missing.join(", ")}. It was created before the SDK's first migration; add the column(s) before starting the bot.`);
  }
}
