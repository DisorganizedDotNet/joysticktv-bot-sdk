// Typed tips. Joystick's tipped event doesn't carry what the viewer typed after `!tip <amount>`: a real `!tip 3 dare1`
// arrived with tip_menu_item null and the message only in the viewer's own chat line. With `typedTipMessages` the SDK
// pairs the two, and the tip is stored while it waits, so nothing is lost if the bot stops in between.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, type BotOptions, type Tip } from "../../src";
import { DEFAULT_TUNING } from "../../src/runtime/tuning";
import { minimalCommands, testBot } from "../../src/testing";

const WAIT_S = DEFAULT_TUNING.typedTipWaitMs / 1000;

function harness(o: { typed?: boolean; receiveBlockedTips?: boolean } = {}, extra: Partial<BotOptions> = {}) {
  const got: Tip[] = [];
  const lines: any[] = [];
  const t = testBot(
    (opts: BotOptions) =>
      createBot(
        {
          info: { name: "Typed", slug: "typed", emoji: "⌨️", operatorName: "Test", contactEmail: "" },
          scopes: [],
          ...minimalCommands,
          ...(o.typed === false ? {} : { typedTipMessages: true }),
          ...(o.receiveBlockedTips ? { receiveBlockedTips: true } : {}),
          onTip: (_ctx, tip) => void got.push(tip),
        },
        { ...opts, ...extra, config: { logLevel: "debug", ...opts.config, ...extra.config }, logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }) },
      ),
    {},
  );
  /** The tipped event exactly as production sent it for a typed tip: no message anywhere. */
  const realTip = (username: string, amount: number, id: string, channel = t.CHANNEL) =>
    t.bot.handleEvent({ v: 2, type: "tipped", id, channel_id: channel, text: `${username} tipped ${amount} tokens.`, data: { who: username, how_much: amount, tip_menu_item: null, is_test: false } });
  const seen = () => got.map((x) => [x.username, x.amount, x.message ?? null, x.attempt ?? null]);
  return { t, got, seen, lines, realTip, logged: (event: string) => lines.filter((l) => l.event === event), pending: () => t.bot.rt.store.pending.all() };
}

test("the chat line first, then the tip: handled at once, with the typed message", () => {
  const { t, seen, realTip, pending, logged } = harness();
  t.chat("Bob", "!tip 50 dare1");
  realTip("Bob", 50, "t1");
  expect(seen()).toEqual([["Bob", 50, "dare1", 1]]);
  expect(pending()).toEqual([]);
  expect(logged("tip.message_received")[0]).toMatchObject({ order: "chat_first", amount: 50 });
});

test("the tip first: it waits, stored, and is handled the moment its chat line arrives", () => {
  const { t, seen, realTip, pending, logged } = harness();
  realTip("Bob", 50, "t1");
  expect(seen()).toEqual([]);
  expect(pending().map((p) => [p.id, p.attempts])).toEqual([["t1", 0]]); // on record, no run started
  t.advance(2);
  t.bot.retryPending(); // still inside the wait: left alone
  expect(seen()).toEqual([]);
  t.chat("bob", "!TIP 50   dare 1 ");
  expect(seen()).toEqual([["Bob", 50, "dare 1", 1]]);
  expect(pending()).toEqual([]);
  expect(logged("tip.message_received")[0]).toMatchObject({ order: "tip_first" });
  // Nothing more happens to it later.
  t.advance(60);
  t.bot.retryPending();
  expect(seen()).toHaveLength(1);
});

test("no chat line: the tip is handled once after the wait, without a message, and that is not counted as a retry", () => {
  const { t, seen, realTip, pending, lines } = harness();
  realTip("Bob", 50, "t1");
  t.advance(WAIT_S + 1);
  t.bot.retryPending();
  expect(seen()).toEqual([["Bob", 50, null, 1]]);
  expect(pending()).toEqual([]);
  t.chat("Bob", "!tip 50 dare1"); // too late: it labels nothing, and nothing runs twice
  t.bot.retryPending();
  expect(seen()).toHaveLength(1);
  t.bot.heartbeat();
  expect(lines.filter((l) => l.event === "bot.reported").at(-1)).toMatchObject({ tips: 1, tips_retried: 0 });
});

test("a line pairs only with the same viewer, channel and amount, and one line labels one tip", () => {
  const { t, seen, realTip } = harness();
  t.chat("Bob", "!tip 50 dare1");
  realTip("Kat", 50, "other-viewer");
  realTip("Bob", 20, "other-amount");
  realTip("Bob", 50, "other-channel", "ch2");
  expect(seen()).toEqual([]);
  realTip("Bob", 50, "the-one");
  realTip("Bob", 50, "second-of-the-same");
  expect(seen()).toEqual([["Bob", 50, "dare1", 1]]);
  t.chat("Bob", "!tip 50 dare2"); // their second line labels their second tip
  expect(seen()).toEqual([
    ["Bob", 50, "dare1", 1],
    ["Bob", 50, "dare2", 1],
  ]);
});

test("a line older than the wait doesn't label a later tip", () => {
  const { t, seen, realTip, logged } = harness();
  t.chat("Bob", "!tip 50 dare1");
  t.advance(WAIT_S + 1);
  realTip("Bob", 50, "t1");
  expect(seen()).toEqual([]); // held for a line of its own
  t.bot.retryPending();
  expect(logged("tip.line_dropped")).toHaveLength(1);
  t.advance(WAIT_S + 1);
  t.bot.retryPending();
  expect(seen()).toEqual([["Bob", 50, null, 1]]);
});

test("a tip that carries its own message (a tip-menu purchase) never waits; a test tip never pairs", () => {
  const { t, seen, pending } = harness();
  t.tip("Bob", 50, { message: "Hydrate!", id: "menu-1" });
  expect(seen()).toEqual([["Bob", 50, "Hydrate!", 1]]);
  t.chat("Host", "!tip 5 dare1");
  t.tip("Host", 5, { test: true, id: "test-1" });
  expect(seen()).toHaveLength(1);
  expect(pending()).toEqual([]);
});

test("a tip delivered twice while it waits is still one tip", () => {
  const { t, seen, realTip, pending } = harness();
  realTip("Bob", 50, "dup");
  realTip("Bob", 50, "dup");
  expect(pending()).toHaveLength(1);
  t.chat("Bob", "!tip 50 dare1");
  realTip("Bob", 50, "dup");
  t.advance(60);
  t.bot.retryPending();
  expect(seen()).toEqual([["Bob", 50, "dare1", 1]]);
});

test("a bot stopped while a tip waits for its line handles it after the restart: the tip is never lost", () => {
  const path = join(tmpdir(), `sdk-typed-${crypto.randomUUID()}.sqlite`);
  const first = harness({}, { config: { dbPath: path } });
  first.realTip("Bob", 50, "held-over-restart");
  expect(first.seen()).toEqual([]);
  first.t.bot.db.$client.close(); // the process stops inside the wait

  const second = harness({}, { config: { dbPath: path } });
  second.t.bot.retryPending();
  expect(second.seen()).toEqual([]); // still inside its wait
  second.t.advance(WAIT_S + 1);
  second.t.bot.retryPending();
  expect(second.seen()).toEqual([["Bob", 50, null, 1]]);
  expect(second.pending()).toEqual([]);
  second.t.bot.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a held tip whose handler fails is retried like any other, keeping its typed message", () => {
  let fail = true;
  const got: (string | undefined)[] = [];
  const t = testBot((opts: BotOptions) =>
    createBot(
      {
        info: { name: "Typed", slug: "typed-retry", emoji: "⌨️", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        typedTipMessages: true,
        onTip: (_ctx, tip) => {
          if (fail) throw new Error("not yet");
          got.push(tip.message);
        },
      },
      { ...opts, logSink: () => {} },
    ),
  );
  t.bot.handleEvent({ v: 2, type: "tipped", id: "r1", channel_id: t.CHANNEL, data: { who: "Bob", how_much: 50, tip_menu_item: null, is_test: false } });
  t.chat("Bob", "!tip 50 dare1");
  expect(t.bot.rt.store.pending.all().map((p) => [p.attempts, (p.payload as { message?: string }).message])).toEqual([[1, "dare1"]]);
  fail = false;
  t.advance(DEFAULT_TUNING.tipRetryMs[0]! / 1000);
  t.bot.retryPending();
  expect(got).toEqual(["dare1"]);
});

test("blocked viewers: their tip isn't held at all, unless the bot takes blocked tips, and then it pairs too", () => {
  const plain = harness();
  plain.t.bot.rt.store.blocks.add(plain.t.CHANNEL, "Troll");
  plain.realTip("Troll", 50, "b1");
  expect(plain.pending()).toEqual([]);
  const takes = harness({ receiveBlockedTips: true });
  takes.t.bot.rt.store.blocks.add(takes.t.CHANNEL, "Troll");
  takes.t.chat("Troll", "!tip 50 dare1");
  takes.realTip("Troll", 50, "b2");
  expect(takes.got.map((x) => [x.message, x.blocked])).toEqual([["dare1", true]]);
});

test("removing the bot from a channel forgets what was waiting there", () => {
  const { t, seen, realTip, pending } = harness();
  t.install();
  realTip("Bob", 50, "gone-1");
  t.chat("Kat", "!tip 20 dare2");
  t.uninstalled();
  expect(pending()).toEqual([]);
  t.install();
  t.chat("Bob", "!tip 50 dare1");
  realTip("Kat", 20, "after");
  expect(seen()).toEqual([]); // Bob's tip went with the channel; Kat's old line labels nothing
});

test("without typedTipMessages nothing waits and chat is never read for tips", () => {
  const { t, seen, realTip } = harness({ typed: false });
  t.chat("Bob", "!tip 50 dare1");
  realTip("Bob", 50, "t1");
  expect(seen()).toEqual([["Bob", 50, null, 1]]);
});

test("no username, chat text or tip message reaches the logs", () => {
  const { t, realTip, lines } = harness();
  t.chat("SecretViewer", "!tip 50 my-private-words");
  realTip("SecretViewer", 50, "p1");
  realTip("SecretViewer", 70, "p2");
  t.advance(WAIT_S + 1);
  t.bot.retryPending();
  const all = JSON.stringify(lines);
  expect(all).not.toContain("SecretViewer");
  expect(all).not.toContain("my-private-words");
});

test("tipsWaiting: a tip waiting for its !tip line, or for a retry, is listed until it's handled; one given up on isn't", () => {
  let fail = true;
  const got: string[] = [];
  const t = testBot((opts: BotOptions) =>
    createBot(
      {
        info: { name: "Typed", slug: "typed-waiting", emoji: "⌨️", operatorName: "Test", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        typedTipMessages: true,
        onTip: (_ctx, tip) => {
          if (fail) throw new Error("not yet");
          got.push(tip.username);
        },
      },
      { ...opts, logSink: () => {} },
    ),
  );
  const at = t.clock.now();
  t.bot.handleEvent({ v: 2, type: "tipped", id: "w1", channel_id: t.CHANNEL, data: { who: "Bob", how_much: 50, tip_menu_item: null, is_test: false } });
  // Waiting for Bob's !tip line.
  expect(t.bot.rt.tipsWaiting(t.CHANNEL)).toEqual([{ username: "Bob", amount: 50, receivedAt: at }]);
  expect(t.bot.rt.tipsWaiting("elsewhere")).toEqual([]);
  t.chat("Bob", "!tip 50 hi");
  // Its handler failed: waiting for the retry.
  expect(t.bot.rt.tipsWaiting(t.CHANNEL)).toEqual([{ username: "Bob", amount: 50, receivedAt: at }]);
  fail = false;
  t.advance(DEFAULT_TUNING.tipRetryMs[0]! / 1000);
  t.bot.retryPending();
  expect(got).toEqual(["Bob"]);
  expect(t.bot.rt.tipsWaiting(t.CHANNEL)).toEqual([]);
  // Given up on: never counted, so not waiting either.
  fail = true;
  t.bot.handleEvent({ v: 2, type: "tipped", id: "w2", channel_id: t.CHANNEL, data: { who: "Kat", how_much: 5, tip_menu_item: "x", is_test: false } });
  t.bot.db.$client.run(`update pending_events set next_attempt_at = ${Number.MAX_SAFE_INTEGER} where id = 'w2'`);
  expect(t.bot.rt.tipsWaiting(t.CHANNEL)).toEqual([]);
});
