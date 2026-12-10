// A tip is money: it is stored before the bot's handler runs, the handler's work is all-or-nothing, and a tip whose
// handler fails (or never finished because the process stopped) is tried again instead of being lost.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, parseTip, type BotOptions, type Tip } from "../../src";
import { DEFAULT_TUNING } from "../../src/runtime/tuning";
import type { ErrorContext } from "../../src/telemetry";
import { minimalCommands, testBot } from "../../src/testing";

type Opt = { onTip: (bot: ReturnType<typeof createBot>, ctx: { channelId: string; say(text: string): void }, tip: Tip) => void | Promise<void> };
function harness(o: Opt, extra: Partial<BotOptions> = {}) {
  const lines: any[] = [];
  const errors: { err: unknown; context: ErrorContext }[] = [];
  let bot!: ReturnType<typeof createBot>;
  const make = (opts: BotOptions) =>
    (bot = createBot(
      {
        info: { name: "Tips", slug: "tips", emoji: "💰", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        onTip: (ctx, tip) => o.onTip(bot, ctx, tip),
        onError: (err, context) => void errors.push({ err, context }),
      },
      { ...opts, ...extra, config: { ...opts.config, ...extra.config }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
    ));
  const t = testBot(make);
  return { t, lines, errors, logged: (event: string) => lines.filter((l) => l.event === event), pending: () => t.bot.rt.store.pending.all() };
}

test("a tip whose handler fails is tried again and counted exactly once; nothing from the failed try is kept or said", () => {
  let calls = 0;
  const counted: number[] = [];
  const { t, logged, pending, errors } = harness({
    onTip: (bot, ctx, tip) => {
      calls++;
      bot.rt.store.blocks.add(ctx.channelId, `marker-${calls}`); // something the handler writes
      ctx.say(`thanks for ${tip.amount} (try ${calls})`);
      if (calls === 1) throw new Error("database is busy");
      counted.push(tip.amount);
    },
  });
  t.tip("kat", 500, { id: "paid-1" });

  // The failed try left nothing behind, and the tip is waiting.
  expect(counted).toEqual([]);
  expect(t.take()).toEqual([]);
  expect(t.bot.rt.store.blocks.list(t.CHANNEL)).toEqual([]);
  expect(pending().map((p) => [p.id, p.attempts, p.lastError])).toEqual([["paid-1", 1, "Error: database is busy"]]);
  expect(logged("tip.retry_scheduled")[0]).toMatchObject({ event_id: "paid-1", runs: 1, retry_in_s: DEFAULT_TUNING.tipRetryMs[0]! / 1000 });
  expect(errors).toHaveLength(1);

  t.bot.retryPending(); // too soon
  expect(calls).toBe(1);
  t.advance(DEFAULT_TUNING.tipRetryMs[0]! / 1000);
  t.bot.retryPending();

  expect(counted).toEqual([500]);
  expect(t.take()).toEqual(["thanks for 500 (try 2)"]);
  expect(t.bot.rt.store.blocks.list(t.CHANNEL).map((b) => b.username)).toEqual(["marker-2"]);
  expect(pending()).toEqual([]);

  // Joystick sending it again, or another retry pass, changes nothing.
  t.tip("kat", 500, { id: "paid-1" });
  t.advance(3600);
  t.bot.retryPending();
  expect(calls).toBe(2);
});

test("a handler's own transaction nests inside, and a tip that succeeds first time leaves nothing pending", () => {
  const { t, pending } = harness({
    onTip: (bot, ctx, tip) => {
      bot.db.transaction(() => {
        bot.rt.store.blocks.add(ctx.channelId, "from-a-nested-transaction");
      });
      ctx.say(`thanks for ${tip.amount}`);
    },
  });
  t.tip("kat", 5, { id: "t1" });
  expect(t.take()).toEqual(["thanks for 5"]);
  expect(t.bot.rt.store.blocks.list(t.CHANNEL)).toHaveLength(1);
  expect(pending()).toEqual([]);
});

test("after every retry fails the tip is given up on loudly, and stays where it can be found", () => {
  let calls = 0;
  const { t, logged, pending, errors } = harness({
    onTip: () => {
      calls++;
      throw new Error("still broken");
    },
  });
  t.tip("kat", 750, { id: "paid-2" });
  for (const wait of DEFAULT_TUNING.tipRetryMs) {
    t.advance(wait / 1000);
    t.bot.retryPending();
  }
  expect(calls).toBe(DEFAULT_TUNING.tipRetryMs.length + 1);
  expect(logged("tip.abandoned")).toHaveLength(1);
  expect(logged("tip.abandoned")[0]).toMatchObject({ level: "error", event_id: "paid-2", amount: 750, runs: DEFAULT_TUNING.tipRetryMs.length + 1 });
  expect(errors.at(-1)!.context).toEqual({ where: "onTip", channelId: t.CHANNEL });
  expect(pending().map((p) => [p.id, p.attempts])).toEqual([["paid-2", DEFAULT_TUNING.tipRetryMs.length + 1]]);

  t.advance(86_400);
  t.bot.retryPending();
  expect(calls).toBe(DEFAULT_TUNING.tipRetryMs.length + 1); // not tried for ever
});

test("an async handler that rejects is retried too, and one still running is never started a second time", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const counted: number[] = [];
  const { t, pending } = harness({
    onTip: async (_bot, _ctx, tip) => {
      calls++;
      if (calls === 1) throw new Error("upstream timeout");
      await gate;
      counted.push(tip.amount);
    },
  });
  t.tip("kat", 40, { id: "a1" });
  await t.flush();
  expect(pending().map((p) => p.attempts)).toEqual([1]);

  t.advance(DEFAULT_TUNING.tipRetryMs[0]! / 1000);
  t.bot.retryPending(); // second run starts and waits on `gate`
  t.advance(DEFAULT_TUNING.tipLeaseMs / 1000 - 1);
  t.bot.retryPending(); // still running, and still holding the tip
  expect(calls).toBe(2);
  release();
  await t.flush();
  expect(counted).toEqual([40]);
  expect(pending()).toEqual([]);
});

test("a handler that never finishes doesn't hold its tip for ever: it is started again, a limited number of times, then given up on", async () => {
  let calls = 0;
  const { t, logged, pending } = harness({ onTip: () => (calls++, new Promise<void>(() => {})) });
  t.tip("kat", 60, { id: "hung-1" });
  t.advance(DEFAULT_TUNING.tipLeaseMs / 1000 + 1); // its hold has lapsed, but this process knows it is still running it
  t.bot.retryPending();
  expect(calls).toBe(1);
  for (let i = 0; i < 10; i++) {
    t.advance(DEFAULT_TUNING.tipHandlerTimeoutMs / 1000 + 1); // past the time limit for one run
    t.bot.retryPending();
  }
  expect(calls).toBe(DEFAULT_TUNING.tipRetryMs.length + 1);
  expect(logged("tip.handler_slow").length).toBeGreaterThanOrEqual(DEFAULT_TUNING.tipRetryMs.length);
  expect(logged("tip.abandoned")).toHaveLength(1);
  expect(pending().map((p) => p.id)).toEqual(["hung-1"]);
  t.bot.stop();
});

test("a bot that must never run a tip twice sets tipRetries to 0: one failed run is reported and kept, not repeated", () => {
  let calls = 0;
  const lines: any[] = [];
  const t = testBot((opts: BotOptions) =>
    createBot(
      {
        info: { name: "Once", slug: "once", emoji: "1️⃣", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        tipRetries: 0,
        onTip: () => {
          calls++;
          throw new Error("failed after changing something in memory");
        },
      },
      { ...opts, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
    ),
  );
  t.tip("kat", 300, { id: "once-1" });
  t.advance(86_400);
  t.bot.retryPending();
  expect(calls).toBe(1);
  expect(lines.filter((l) => l.event === "tip.abandoned")).toHaveLength(1);
  expect(t.bot.rt.store.pending.all().map((p) => p.id)).toEqual(["once-1"]);
});

test("the handler is told which run this is, and when the tip arrived", () => {
  const runs: [number | undefined, boolean][] = [];
  const { t } = harness({
    onTip: (_bot, _ctx, tip) => {
      runs.push([tip.attempt, tip.receivedAt !== undefined]);
      if (runs.length === 1) throw new Error("once");
    },
  });
  t.tip("kat", 5, { id: "n1" });
  t.advance(DEFAULT_TUNING.tipRetryMs[0]! / 1000);
  t.bot.retryPending();
  expect(runs).toEqual([
    [1, false],
    [2, true],
  ]);
});

test("a handler that returns something promise-like is waited for, and its later failure is seen", async () => {
  let calls = 0;
  const { t, pending, logged } = harness({
    onTip: (() => {
      calls++;
      return { then: (_ok: () => void, fail: (e: Error) => void) => setTimeout(() => fail(new Error("failed later")), 5) };
    }) as any,
  });
  t.tip("kat", 700, { id: "thenable-1" });
  expect(pending()).toHaveLength(1); // not finished just because it returned
  await Bun.sleep(30);
  expect(logged("handler.failed")).toHaveLength(1);
  expect(pending().map((p) => p.lastError)).toEqual(["Error: failed later"]);
  expect(calls).toBe(1);
});

test("a tip taken in before the process stopped is handled after it starts again", () => {
  const path = join(tmpdir(), `sdk-tips-${crypto.randomUUID()}.sqlite`);
  const counted: string[] = [];
  const first = harness({ onTip: () => {} }, { config: { dbPath: path } });
  // As if the process died right after taking the tip in: stored, its handler never ran.
  first.t.bot.rt.store.pending.accept("paid-3", "tipped", "ch1", { eventId: "paid-3", channelId: "ch1", username: "kat", amount: 900 }, DEFAULT_TUNING.tipLeaseMs);
  first.t.bot.db.$client.close();

  const second = harness({ onTip: (_bot, _ctx, tip) => void counted.push(`${tip.username}:${tip.amount}`) }, { config: { dbPath: path } });
  second.t.bot.retryPending(); // within the first run's head start: left alone
  expect(counted).toEqual([]);
  second.t.advance(DEFAULT_TUNING.tipLeaseMs / 1000);
  second.t.bot.retryPending();
  expect(counted).toEqual(["kat:900"]);
  expect(second.pending()).toEqual([]);
  second.t.bot.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a tip event that can't be read is an error with the event's shape, never a silent 'unknown event'", () => {
  let calls = 0;
  const { t, logged, errors } = harness({ onTip: () => void calls++ });
  t.bot.handleEvent({ v: 2, type: "tipped", id: "odd-1", channel_id: t.CHANNEL, text: "", data: { who: "kat", how_much: { amount: 5 }, is_test: false } });
  expect(calls).toBe(0);
  expect(logged("tip.unreadable")[0]).toMatchObject({ level: "error", channel: t.CHANNEL, event_id: "odd-1" });
  expect(JSON.stringify(logged("tip.unreadable")[0])).not.toContain("kat");
  expect(errors[0]!.context).toEqual({ where: "tip", channelId: t.CHANNEL });
  t.bot.heartbeat();
  expect(logged("bot.heartbeat").at(-1)).toMatchObject({ tips_unreadable: 1, unknown_events: 0 });
});

test("amounts written with thousands separators are read; anything that isn't a whole number of tokens is not", () => {
  const tip = (how_much: unknown) => parseTip({ v: 2, type: "tipped", id: "x", channel_id: "c", data: { who: "kat", how_much } })?.amount;
  expect(tip("1,000")).toBe(1000);
  expect(tip("12,345,678")).toBe(12_345_678);
  expect(tip("250")).toBe(250);
  expect(tip(250)).toBe(250);
  expect(tip("1,00")).toBeUndefined();
  expect(tip("1.5")).toBeUndefined();
  expect(tip("lots")).toBeUndefined();
  expect(parseTip({ v: 2, type: "tipped", id: "x", channel_id: "c", text: "kat tipped 1,000 tokens", data: {} })?.amount).toBe(1000);
});

test("a tip without an event id still reaches the bot once (it can't be tracked, so it gets one try)", () => {
  const counted: number[] = [];
  const { t, pending } = harness({ onTip: (_b, _c, tip) => void counted.push(tip.amount) });
  t.bot.handleEvent({ v: 2, type: "tipped", channel_id: t.CHANNEL, data: { who: "kat", how_much: 7, is_test: false } });
  expect(counted).toEqual([7]);
  expect(pending()).toEqual([]);
});

test("shutdown waits for a handler that is still working, with the database still open, before it exits", async () => {
  const order: string[] = [];
  const { t } = harness({
    onTip: async (bot, ctx) => {
      await Bun.sleep(40);
      bot.rt.store.blocks.add(ctx.channelId, "written-during-shutdown");
      order.push("handler finished");
    },
  });
  t.tip("kat", 5, { id: "s1" });
  await t.bot.shutdown("SIGTERM", { exit: () => void order.push("exit") });
  expect(order).toEqual(["handler finished", "exit"]);
});

// ---------- found by the second review ----------

test("a database error while recording an async handler's result never ends the process, and the tip isn't run again", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  let calls = 0;
  const { t, logged, pending } = harness({
    onTip: async () => {
      calls++;
      await Bun.sleep(5);
    },
  });
  const store = t.bot.rt.store.pending as any;
  const realDone = store.done;
  let busy = true;
  store.done = (...args: unknown[]) => {
    if (busy) throw new Error("database is locked");
    return realDone(...args);
  };
  t.tip("kat", 80, { id: "busy-1" });
  await Bun.sleep(30);
  expect(logged("tip.bookkeeping_failed")).toHaveLength(1);
  expect(pending()).toHaveLength(1); // handled, but its row is still there

  t.advance(3600);
  t.bot.retryPending(); // still busy: it must not be started again
  expect(calls).toBe(1);
  busy = false;
  t.bot.retryPending();
  expect(pending()).toEqual([]);
  expect(calls).toBe(1);

  // The failure path is guarded the same way.
  const realFailed = store.failed;
  store.failed = () => {
    throw new Error("database is locked");
  };
  const failing = harness({ onTip: async () => Promise.reject(new Error("nope")) });
  (failing.t.bot.rt.store.pending as any).failed = store.failed;
  failing.t.tip("kat", 5, { id: "busy-2" });
  await Bun.sleep(30);
  expect(failing.logged("tip.bookkeeping_failed")).toHaveLength(1);
  store.failed = realFailed;
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

test("a run that reports after another run has taken the tip changes nothing, and says so", async () => {
  const path = join(tmpdir(), `sdk-fence-${crypto.randomUUID()}.sqlite`);
  let now = 1_800_000_000_000;
  const clock = { now: () => now };
  const settle: Record<string, { ok: () => void; fail: (e: Error) => void }> = {};
  const lines: any[] = [];
  const make = (name: string) =>
    createBot(
      {
        info: { name: "Fence", slug: "fence", emoji: "🚧", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        onTip: () => new Promise<void>((ok, fail) => (settle[name] = { ok, fail })),
      },
      { clock, config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, by: name, ...JSON.parse(line) }) },
    );
  const a = make("A");
  const b = make("B");
  a.handleEvent({ v: 2, type: "tipped", id: "f1", channel_id: "ch", data: { who: "kat", how_much: 5, is_test: false } }); // A: run 1
  now += DEFAULT_TUNING.tipLeaseMs + 1; // A's hold lapses (its process stalled)
  b.retryPending(); // B takes the tip: run 2
  const held = () => b.rt.store.pending.all().map((p) => [p.attempts, p.nextAttemptAt - now]);
  expect(held()).toEqual([[2, DEFAULT_TUNING.tipLeaseMs]]);

  settle.A!.fail(new Error("run 1 fails late"));
  await Bun.sleep(10);
  expect(held()).toEqual([[2, DEFAULT_TUNING.tipLeaseMs]]); // B's hold is untouched: no early third run
  expect(lines.filter((l) => l.event === "tip.late_result" && l.by === "A")).toHaveLength(1);

  settle.B!.ok();
  await Bun.sleep(10);
  expect(b.rt.store.pending.all()).toEqual([]);
  a.stop();
  b.stop();
  a.db.$client.close();
  b.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a run that couldn't even start (the database was busy) isn't counted as one of the tip's runs", () => {
  const path = join(tmpdir(), `sdk-unstart-${crypto.randomUUID()}.sqlite`);
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const counted: number[] = [];
  const lines: any[] = [];
  let now = 1_800_000_000_000;
  const bot = createBot(
    { info: { name: "Once", slug: "unstart", emoji: "1️⃣", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, tipRetries: 0, onTip: (_c, tip) => void counted.push(tip.amount) },
    { clock: { now: () => now }, config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
  );
  bot.db.$client.run("PRAGMA busy_timeout = 30");
  const other = new Database(path);
  // The database is locked by something else in the moment between taking the tip in and starting its handler.
  const store = bot.rt.store.pending as any;
  const realAccept = store.accept;
  store.accept = (...args: unknown[]) => {
    const fresh = realAccept(...args);
    other.run("BEGIN IMMEDIATE");
    return fresh;
  };
  bot.handleEvent({ v: 2, type: "tipped", id: "u1", channel_id: "ch", data: { who: "kat", how_much: 900, is_test: false } });
  other.run("COMMIT");
  expect(counted).toEqual([]);
  expect(lines.filter((l) => l.event === "tip.abandoned" || l.event === "handler.failed")).toEqual([]);
  expect(lines.filter((l) => l.event === "tip.not_started")).toHaveLength(1);

  now += 1001;
  bot.retryPending();
  expect(counted).toEqual([900]); // its one allowed run, which it still had
  expect(bot.rt.store.pending.all()).toEqual([]);
  bot.db.$client.close();
  other.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("tips held in memory are said once, wait in order, and none is dropped when a pass can only store some of them", () => {
  const path = join(tmpdir(), `sdk-parked-${crypto.randomUUID()}.sqlite`);
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const counted: string[] = [];
  const lines: any[] = [];
  const bot = createBot(
    { info: { name: "Park", slug: "park", emoji: "🅿️", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, onTip: (_c, tip) => void counted.push(tip.eventId!) },
    { config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
  );
  bot.db.$client.run("PRAGMA busy_timeout = 20");
  const other = new Database(path);
  const tip = (id: string) => ({ v: 2, type: "tipped", id, channel_id: "ch", data: { who: "kat", how_much: 5, is_test: false } });
  other.run("BEGIN IMMEDIATE");
  for (const id of ["p1", "p2", "p3"]) bot.handleEvent(tip(id));
  bot.retryPending();
  bot.retryPending();
  expect(lines.filter((l) => l.event === "tip.intake_failed").map((l) => l.event_id)).toEqual(["p1", "p2", "p3"]); // once each, not once a pass
  other.run("COMMIT");

  // The database turns busy again right after the first one is stored.
  const store = bot.rt.store.pending as any;
  const realAccept = store.accept;
  let stored = 0;
  store.accept = (...args: unknown[]) => {
    if (stored >= 1) throw new Error("database is locked");
    stored++;
    return realAccept(...args);
  };
  bot.retryPending();
  expect(counted).toEqual(["p1"]);
  store.accept = realAccept;
  bot.retryPending();
  expect(counted).toEqual(["p1", "p2", "p3"]);
  expect(bot.rt.store.pending.all()).toEqual([]);
  bot.db.$client.close();
  other.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("tipRetries that isn't a whole number from 0 to 5 can't make a tip run for ever", () => {
  for (const [given, runs] of [
    [Number.NaN, 6],
    [1.5, 2],
    [-3, 1],
    [99, 6],
  ] as const) {
    let calls = 0;
    const t = testBot((opts: BotOptions) =>
      createBot(
        { info: { name: "N", slug: `n${runs}${calls}`, emoji: "#️⃣", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, tipRetries: given, onTip: () => (calls++, Promise.reject(new Error("no"))) },
        { ...opts, logSink: () => {} },
      ),
    );
    t.tip("kat", 5, { id: "n1" });
    for (let i = 0; i < 12; i++) {
      t.advance(1000);
      t.bot.retryPending();
    }
    expect([given, calls]).toEqual([given, runs]);
  }
});

// ---------- found by the third review ----------

test("a tip still held in memory is never handled once the streamer has removed the bot, even if the database is locked at that moment", () => {
  const path = join(tmpdir(), `sdk-gone-${crypto.randomUUID()}.sqlite`);
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const counted: string[] = [];
  const lines: any[] = [];
  const bot = createBot(
    { info: { name: "Gone", slug: "gone", emoji: "👋", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, onTip: (_c, tip) => void counted.push(tip.eventId!) },
    { config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
  );
  bot.db.$client.run("PRAGMA busy_timeout = 20");
  bot.rt.store.installs.save({ accessToken: `x.${btoa(JSON.stringify({ channel_id: "ch" }))}.x`, refreshToken: "r", expiresAt: Date.now() + 86_400_000 });
  const other = new Database(path);
  other.run("BEGIN IMMEDIATE");
  bot.handleEvent({ v: 2, type: "tipped", id: "held-1", channel_id: "ch", data: { who: "kat", how_much: 5, is_test: false } });
  bot.handleEvent({ v: 2, type: "tipped", id: "held-2", channel_id: "other-channel", data: { who: "kat", how_much: 5, is_test: false } });
  try {
    bot.handleEvent({ v: 2, type: "uninstalled", id: "gone-1", channel_id: "ch", data: { username: "Host" } }); // removing the install fails: locked
  } catch {}
  other.run("COMMIT");
  bot.retryPending();
  expect(counted).toEqual(["held-2"]);
  expect(lines.filter((l) => l.event === "pending.removed")[0]).toMatchObject({ channel: "ch", count: 1 });
  bot.stop();
  bot.db.$client.close();
  other.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a repeat of a tip that was given up on is a duplicate, even after its id is no longer remembered as seen; nothing queues up behind it", () => {
  let calls = 0;
  const lines: any[] = [];
  const t = testBot((opts: BotOptions) =>
    createBot(
      { info: { name: "Again", slug: "again", emoji: "🔁", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, tipRetries: 0, onTip: (_c, tip) => (calls++, tip.eventId === "old-1" ? Promise.reject(new Error("no")) : undefined) },
      { ...opts, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
    ),
  );
  t.tip("kat", 5, { id: "old-1" });
  expect(calls).toBe(1);
  t.bot.db.$client.run("DELETE FROM seen_events"); // a week later: seen ids are pruned, the row given up on is kept
  t.tip("kat", 5, { id: "old-1" });
  t.tip("kat", 5, { id: "new-1" });
  t.bot.retryPending();
  expect(calls).toBe(2); // old-1 once, new-1 once
  expect(lines.filter((l) => l.event === "tip.intake_failed")).toEqual([]);
  expect(t.bot.rt.store.pending.all().map((p) => p.id)).toEqual(["old-1"]);
});

test("a held tip that can't be stored for a reason other than a busy database doesn't hold up the ones behind it", () => {
  const counted: string[] = [];
  const { t } = harness({ onTip: (_b, _c, tip) => void counted.push(tip.eventId!) });
  const store = t.bot.rt.store.pending as any;
  const realAccept = store.accept;
  let locked = true;
  let badFails = true;
  store.accept = (id: string, ...rest: unknown[]) => {
    if (locked) throw new Error("database is locked");
    if (id === "bad" && badFails) throw new Error("disk I/O error");
    return realAccept(id, ...rest);
  };
  for (const id of ["bad", "g1", "g2"]) t.tip("kat", 5, { id });
  locked = false;
  t.bot.retryPending();
  expect(counted).toEqual(["g1", "g2"]);
  t.bot.retryPending();
  expect(counted).toEqual(["g1", "g2"]);
  badFails = false;
  t.bot.retryPending();
  expect(counted).toEqual(["g1", "g2", "bad"]); // it was kept, not dropped
});

test("while the database is locked a retry pass ends at the first row, and says so once", () => {
  let fail = true;
  const counted: string[] = [];
  const { t, logged } = harness({
    onTip: (_b, _c, tip) => {
      if (fail) throw new Error("not yet");
      counted.push(tip.eventId!);
    },
  });
  for (const id of ["w1", "w2", "w3"]) t.tip("kat", 5, { id });
  fail = false;
  t.advance(3);
  const store = t.bot.rt.store.pending as any;
  const realClaim = store.claim;
  let claims = 0;
  store.claim = () => {
    claims++;
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  };
  t.bot.retryPending();
  expect(claims).toBe(1); // not one timeout per waiting tip
  t.bot.retryPending();
  expect(claims).toBe(2);
  expect(logged("tip.retry_waiting")).toHaveLength(1);
  store.claim = realClaim;
  t.bot.retryPending();
  expect(counted.sort()).toEqual(["w1", "w2", "w3"]);
});

test("giving up on a tip is tied to the run and said once: a second process, or a late failure, changes and says nothing", async () => {
  const path = join(tmpdir(), `sdk-abandon-${crypto.randomUUID()}.sqlite`);
  let now = 1_800_000_000_000;
  const clock = { now: () => now };
  const lines: any[] = [];
  let failA!: (e: Error) => void;
  const make = (name: string) =>
    createBot(
      {
        info: { name: "Give", slug: "give", emoji: "🏳️", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        tipRetries: 0,
        onTip: () => new Promise<void>((_ok, fail) => (failA = fail)),
      },
      { clock, config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: (level, line) => void lines.push({ level, by: name, ...JSON.parse(line) }) },
    );
  const a = make("A");
  const b = make("B");
  a.handleEvent({ v: 2, type: "tipped", id: "g1", channel_id: "ch", data: { who: "kat", how_much: 5, is_test: false } });
  const asRead = b.rt.store.pending.all()[0]!;

  // A run that has just renewed its hold isn't given up on by someone who read the row before that.
  now += 1000;
  expect(a.rt.store.pending.renew("g1", 1, DEFAULT_TUNING.tipLeaseMs)).toBe(true);
  expect(b.rt.store.pending.abandon("g1", 1, { nextAttemptAt: asRead.nextAttemptAt })).toBe(false);

  now += DEFAULT_TUNING.tipLeaseMs + 1; // A stalls; its hold lapses; B finds the tip with its only run used up
  b.retryPending();
  b.retryPending();
  failA(new Error("run 1 fails late"));
  await Bun.sleep(10);
  a.retryPending();
  expect(lines.filter((l) => l.event === "tip.abandoned").map((l) => l.by)).toEqual(["B"]);
  expect(lines.filter((l) => l.event === "tip.late_result").map((l) => l.by)).toEqual(["A"]);
  expect(b.rt.store.pending.all().map((p) => p.lastError)).toEqual(["its last run never finished"]); // not overwritten
  a.stop();
  b.stop();
  a.db.$client.close();
  b.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a log sink that returns a rejecting promise can't end the process", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const { createLogger } = await import("../../src/telemetry/log");
  const log = createLogger("x", {}, (async () => Promise.reject(new Error("the log shipper is down"))) as any);
  log.info("a", "b");
  log.error("c", "d", {}, new Error("e"));
  await Bun.sleep(10);
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

test("held tips are not quiet: a busy pass says so, one that can't be stored is said every minute, and the heartbeat counts them", () => {
  const { t, logged, lines } = harness({ onTip: () => {} });
  const store = t.bot.rt.store.pending as any;
  const realAccept = store.accept;
  let why = "database is locked";
  store.accept = () => {
    throw new Error(why);
  };
  t.tip("kat", 5, { id: "q1" });
  t.bot.retryPending();
  t.bot.retryPending();
  expect(logged("tip.retry_waiting")).toHaveLength(1);
  t.bot.heartbeat();
  expect(lines.filter((l) => l.event === "bot.heartbeat").at(-1)).toMatchObject({ tips_held: 1 });

  why = "disk I/O error";
  for (let i = 0; i < 130; i++) {
    t.advance(1);
    t.bot.retryPending();
  }
  expect(logged("tip.intake_failing").length).toBe(3); // at once, then once a minute: not once a second, not never
  store.accept = realAccept;
  t.bot.retryPending();
  t.bot.heartbeat();
  expect(lines.filter((l) => l.event === "bot.heartbeat").at(-1)).toMatchObject({ tips_held: 0 });
});
