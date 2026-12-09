import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sdkSchema } from "./schema";

export type SdkDb = BunSQLiteDatabase<typeof sdkSchema>;

/** Opens the bot's SQLite file and runs its migrations (the SDK's tables + the bot's own). */
export function openDb<S extends Record<string, unknown>>(path: string, schema: S, migrationsFolder: string) {
  const sqlite = new Database(path, { create: true });
  sqlite.run("PRAGMA journal_mode = WAL");
  sqlite.run("PRAGMA busy_timeout = 5000");
  const db = drizzle({ client: sqlite, schema: { ...sdkSchema, ...schema } });
  migrate(db, { migrationsFolder });
  return db;
}
