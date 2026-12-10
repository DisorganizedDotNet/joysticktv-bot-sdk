import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sdkSchema } from "./schema";

export type SdkDb = BunSQLiteDatabase<typeof sdkSchema>;

/** The SDK's own migrations, shipped next to this file. */
// fileURLToPath, not `.pathname`: a URL's pathname is percent-encoded, so a folder with a space in its name would be
// looked for under a name that doesn't exist.
const SDK_MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
/** Where the SDK records which of its migrations ran: its own table, apart from the bot's (Drizzle's default). */
export const SDK_MIGRATIONS_TABLE = "__sdk_migrations";

/**
 * Opens the bot's SQLite file and brings it up to date: the SDK's own tables first, then the bot's migrations if it has
 * any. The two are tracked separately, so upgrading the SDK never means regenerating a bot's migrations.
 */
export function openDb<S extends Record<string, unknown>>(path: string, schema: S, migrationsFolder?: string) {
  const isFile = path !== ":memory:" && path !== "" && !path.startsWith("file:");
  const existed = isFile && existsSync(path);
  const sqlite = new Database(path, { create: true });
  // The file holds every streamer's tokens. One this call creates is made readable by the bot's own user only, before
  // the first write, so the write-ahead log SQLite creates next to it gets the same permissions. One that was already
  // there keeps the permissions it was given (a backup job may be reading it through its group).
  if (isFile && !existed) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // A filesystem without permissions: nothing to tighten.
    }
  }
  sqlite.run("PRAGMA journal_mode = WAL");
  sqlite.run("PRAGMA busy_timeout = 5000");
  const db = drizzle({ client: sqlite, schema: { ...sdkSchema, ...schema } });
  migrate(db, { migrationsFolder: SDK_MIGRATIONS, migrationsTable: SDK_MIGRATIONS_TABLE });
  if (migrationsFolder) migrate(db, { migrationsFolder });
  return db;
}
