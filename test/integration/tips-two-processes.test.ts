// Tips under the conditions that broke the first version: two real processes on one database file, a handler that
// writes through its own connection, and a database that is locked when a tip arrives.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, type BotOptions, type Tip } from "../../src";
import { TIP_RETRY_MS } from "../../src/runtime/pipeline";
import { minimalCommands } from "../../src/testing";

const files: string[] = [];
const newPath = () => {
  const p = join(tmpdir(), `sdk-two-${crypto.randomUUID()}.sqlite`);
  files.push(p);
  return p;
};
afterEach(() => {
  for (const p of files.splice(0)) for (const f of [p, `${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
});

const info = (slug: string) => ({ name: "Two", slug, command: "two", emoji: "✌️", operatorName: "Test", contactEmail: "" });
function bot(path: string, onTip: (b: ReturnType<typeof createBot>, tip: Tip) => void | Promise<void>, extra: Partial<BotOptions> = {}) {
  const lines: any[] = [];
  let b!: ReturnType<typeof createBot>;
  b = createBot(
    { info: info("two"), scopes: [], ...minimalCommands, onTip: (_ctx, tip) => onTip(b, tip) },
    { config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }), ...extra },
  );
  return { b, lines };
}
const tipEvent = (id: string, amount: number) => ({ v: 2, type: "tipped", id, channel_id: "ch", data: { who: "kat", how_much: amount, is_test: false } });

for (const mode of ["sync", "async"] as const) {
  test(`two processes on one database: every waiting tip is handled by exactly one of them (${mode} handler)`, async () => {
    const path = newPath();
    const N = 150;
    // A first process took these tips in and died before handling any: they are all waiting, their holds run out.
    const setup = bot(path, () => {});
    setup.b.db.$client.run("CREATE TABLE counted (id text NOT NULL, by text NOT NULL, amount integer NOT NULL)");
    for (let i = 0; i < N; i++) setup.b.rt.store.pending.accept(`tip-${i}`, "tipped", "ch", { eventId: `tip-${i}`, channelId: "ch", username: "kat", amount: 100 }, -1);
    setup.b.db.$client.close();

    const worker = new URL("./tip-worker.ts", import.meta.url).pathname;
    const run = (name: string) => Bun.spawn(["bun", worker, path, name, mode, "1500"], { stdout: "ignore", stderr: "pipe" });
    const [a, b] = [run("A"), run("B")];
    const [codeA, codeB] = await Promise.all([a.exited, b.exited]);
    expect([codeA, codeB, await new Response(a.stderr).text(), await new Response(b.stderr).text()]).toEqual([0, 0, "", ""]);

    const db = new Database(path, { readonly: true });
    const counted = db.query("select id, count(*) as n from counted group by id").all() as { id: string; n: number }[];
    const by = db.query("select by, count(*) as n from counted group by by").all() as { by: string; n: number }[];
    const total = (db.query("select coalesce(sum(amount), 0) as t from counted").get() as { t: number }).t;
    const left = (db.query("select count(*) as n from pending_events").get() as { n: number }).n;
    db.close();
    expect(counted.filter((c) => c.n !== 1)).toEqual([]); // none twice
    expect(counted).toHaveLength(N); // none missed
    expect(total).toBe(N * 100);
    expect(left).toBe(0);
    expect(by.length).toBeGreaterThan(0);
  }, 20_000);
}

test("a handler that writes through its own connection can't count a tip more than once: it fails loudly, with the reason", () => {
  const path = newPath();
  let now = 1_800_000_000_000;
  const mine = new Database(path, { create: true });
  mine.run("PRAGMA journal_mode = WAL");
  mine.run("CREATE TABLE total (n integer)");
  const { b, lines } = bot(path, (_b, tip) => void mine.run("INSERT INTO total VALUES (?)", [tip.amount]), { clock: { now: () => now } });
  b.handleEvent(tipEvent("own-1", 500));
  for (const wait of TIP_RETRY_MS) {
    now += wait;
    b.retryPending();
  }
  const got = mine.query("select count(*) as n from total").get() as { n: number };
  expect(got.n).toBeLessThanOrEqual(1);
  expect(lines.filter((l) => l.event === "tip.retry_scheduled")[0]?.hint).toContain("bot.db");
  expect(lines.filter((l) => l.event === "tip.abandoned")).toHaveLength(got.n === 0 ? 1 : 0);
  b.db.$client.close();
  mine.close();
});

test("a tip that arrives while the database is locked is held, said out loud with its id and amount, and handled once it can be stored", () => {
  const path = newPath();
  const counted: number[] = [];
  const { b, lines } = bot(path, (_b, tip) => void counted.push(tip.amount));
  b.db.$client.run("PRAGMA busy_timeout = 50");
  const other = new Database(path);
  other.run("BEGIN IMMEDIATE");
  b.handleEvent(tipEvent("locked-1", 5000));
  b.handleEvent(tipEvent("locked-1", 5000)); // delivered again meanwhile: still one tip
  expect(counted).toEqual([]);
  const said = lines.filter((l) => l.event === "tip.intake_failed");
  expect(said).toHaveLength(1);
  expect(said[0]).toMatchObject({ level: "error", event_id: "locked-1", amount: 5000 });
  b.retryPending(); // still locked
  expect(counted).toEqual([]);

  other.run("COMMIT");
  b.retryPending();
  expect(counted).toEqual([5000]);
  b.handleEvent(tipEvent("locked-1", 5000));
  expect(counted).toEqual([5000]);
  expect(b.rt.store.pending.all()).toEqual([]);
  b.db.$client.close();
  other.close();
});
