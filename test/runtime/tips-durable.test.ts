// A tip is money: it is stored before the bot's handler runs, the handler's work is all-or-nothing, and a tip whose
// handler fails (or never finished because the process stopped) is tried again instead of being lost.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, parseTip, type BotOptions, type Tip } from "../../src";
import { TIP_LEASE_MS, TIP_RETRY_MS } from "../../src/runtime/pipeline";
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
        info: { name: "Tips", slug: "tips", command: "tips", emoji: "💰", operatorName: "Test", contactEmail: "" },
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
  expect(logged("tip.retry_scheduled")[0]).toMatchObject({ event_id: "paid-1", runs: 1, retry_in_s: TIP_RETRY_MS[0]! / 1000 });
  expect(errors).toHaveLength(1);

  t.bot.retryPending(); // too soon
  expect(calls).toBe(1);
  t.advance(TIP_RETRY_MS[0]! / 1000);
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
  for (const wait of TIP_RETRY_MS) {
    t.advance(wait / 1000);
    t.bot.retryPending();
  }
  expect(calls).toBe(TIP_RETRY_MS.length + 1);
  expect(logged("tip.abandoned")).toHaveLength(1);
  expect(logged("tip.abandoned")[0]).toMatchObject({ level: "error", event_id: "paid-2", amount: 750, runs: TIP_RETRY_MS.length + 1 });
  expect(errors.at(-1)!.context).toEqual({ where: "onTip", channelId: t.CHANNEL });
  expect(pending().map((p) => [p.id, p.attempts])).toEqual([["paid-2", TIP_RETRY_MS.length + 1]]);

  t.advance(86_400);
  t.bot.retryPending();
  expect(calls).toBe(TIP_RETRY_MS.length + 1); // not tried for ever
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

  t.advance(TIP_RETRY_MS[0]! / 1000);
  t.bot.retryPending(); // second run starts and waits on `gate`
  t.advance(TIP_LEASE_MS / 1000 - 1);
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
  for (let i = 0; i < 10; i++) {
    t.advance(TIP_LEASE_MS / 1000); // the run's hold on the tip runs out (nothing renews it on this clock)
    t.bot.retryPending();
  }
  expect(calls).toBe(TIP_RETRY_MS.length + 1);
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
        info: { name: "Once", slug: "once", command: "once", emoji: "1️⃣", operatorName: "Test", contactEmail: "" },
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
  t.advance(TIP_RETRY_MS[0]! / 1000);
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
  first.t.bot.rt.store.pending.accept("paid-3", "tipped", "ch1", { eventId: "paid-3", channelId: "ch1", username: "kat", amount: 900 }, TIP_LEASE_MS);
  first.t.bot.db.$client.close();

  const second = harness({ onTip: (_bot, _ctx, tip) => void counted.push(`${tip.username}:${tip.amount}`) }, { config: { dbPath: path } });
  second.t.bot.retryPending(); // within the first run's head start: left alone
  expect(counted).toEqual([]);
  second.t.advance(TIP_LEASE_MS / 1000);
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
