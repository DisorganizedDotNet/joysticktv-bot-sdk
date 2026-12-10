// The SDK brings its own tables up to date, tracked apart from the bot's migrations.
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SDK_MIGRATIONS_TABLE } from "../../src/storage/db";
import journal from "../../src/storage/migrations/meta/_journal.json";

/** How many migrations the SDK ships. */
const SDK_MIGRATIONS = journal.entries.length;

const dir = mkdtempSync(join(tmpdir(), "sdk-migrations-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const tables = (db: Database) => (db.query("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((r) => r.name);
const count = (db: Database, table: string) => (db.query(`select count(*) as n from ${table}`).get() as { n: number }).n;

/** A bot's own Drizzle migrations folder: one table, dated `when`. */
function botMigrations(name: string, when: number) {
  const folder = join(dir, name);
  mkdirSync(join(folder, "meta"), { recursive: true });
  writeFileSync(join(folder, "0000_bot.sql"), "CREATE TABLE `scores` (`viewer` text PRIMARY KEY NOT NULL, `points` integer NOT NULL);\n");
  writeFileSync(join(folder, "meta", "_journal.json"), JSON.stringify({ version: "7", dialect: "sqlite", entries: [{ idx: 0, version: "6", when, tag: "0000_bot", breakpoints: true }] }));
  return folder;
}

test("a new database gets the SDK's tables, and a bot with no tables of its own needs no migrations folder", () => {
  const db = openDb(":memory:", {}).$client;
  expect(tables(db)).toEqual(expect.arrayContaining(["blocked_users", "channel_settings", "installs", "seen_events", SDK_MIGRATIONS_TABLE]));
  expect(tables(db)).not.toContain("__drizzle_migrations");
  expect(count(db, SDK_MIGRATIONS_TABLE)).toBe(SDK_MIGRATIONS);
});

test("the bot's migrations run after the SDK's and are tracked separately; opening again changes nothing", () => {
  const path = join(dir, "bot.sqlite");
  const folder = botMigrations("bot", Date.now());
  openDb(path, {}, folder).$client.close();
  const db = openDb(path, {}, folder).$client;
  expect(tables(db)).toEqual(expect.arrayContaining(["scores", "installs", SDK_MIGRATIONS_TABLE, "__drizzle_migrations"]));
  expect(count(db, SDK_MIGRATIONS_TABLE)).toBe(SDK_MIGRATIONS);
  expect(count(db, "__drizzle_migrations")).toBe(1);
  db.close();
});

test("the SDK's migrations still run on a database whose bot migrations are dated later", () => {
  // With one shared table, Drizzle would skip anything dated before the last migration it recorded.
  const path = join(dir, "later.sqlite");
  const folder = botMigrations("later", Date.now() + 10 * 365 * 86_400_000);
  const first = new Database(path, { create: true });
  first.run("CREATE TABLE `__drizzle_migrations` (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  first.run("CREATE TABLE `scores` (`viewer` text PRIMARY KEY NOT NULL, `points` integer NOT NULL)");
  first.run(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('x', ${Date.now() + 10 * 365 * 86_400_000})`);
  first.close();
  const db = openDb(path, {}, folder).$client;
  expect(tables(db)).toEqual(expect.arrayContaining(["installs", "seen_events", "channel_settings", "blocked_users"]));
  db.close();
});

