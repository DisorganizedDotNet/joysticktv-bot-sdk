// The outgoing queue's journal: every waiting message is on record until the instant it is sent, a message is sent
// only by whoever deleted its record, and a journal that fails never stops chat.
import { expect, test } from "bun:test";
import { JOURNAL_BUSY_MS, MAX_TIPS_WAITING, MAX_WAIT_MS, Outbox, type Journal, type Outgoing } from "../../src/runtime/outbox";
import { createBot } from "../../src";
import { minimalCommands } from "../../src/testing";

function memoryJournal() {
  const rows = new Map<number, { channelId: string; msg: Outgoing; at: number }>();
  let next = 1;
  const state = { failAdd: false, failTake: false, adds: 0, takes: 0 };
  const journal: Journal = {
    add(channelId, msg, at) {
      state.adds++;
      if (state.failAdd) throw new Error("database is locked");
      rows.set(next, { channelId, msg, at });
      return next++;
    },
    take(row, channelId, msg, at) {
      state.takes++;
      if (state.failTake) throw new Error("database is locked");
      const held = rows.get(row);
      if (!held || held.channelId !== channelId || held.at !== at) return false;
      if (held.msg.text !== msg.text || held.msg.kind !== msg.kind || (held.msg.to ?? "") !== (msg.to ?? "") || !!held.msg.important !== !!msg.important) return false;
      return rows.delete(row);
    },
  };
  return { journal, rows, state, texts: () => [...rows.values()].map((r) => r.msg.text) };
}
const cmd = (text: string): Outgoing => ({ kind: "command", text });

test("a message is on record while it waits and leaves the record in the instant before it is sent", async () => {
  const j = memoryJournal();
  const sent: string[] = [];
  let recordAtSend: string[] = [];
  const box = new Outbox((_c, m) => ((recordAtSend = j.texts()), void sent.push(m.text)), 40, 5, undefined, undefined, { journal: j.journal });
  box.enqueue("ch", cmd("one"));
  box.enqueue("ch", cmd("two"));
  expect(j.texts()).toEqual(["one", "two"]);
  await Bun.sleep(15);
  expect(sent).toEqual(["one"]);
  expect(recordAtSend).toEqual(["two"]); // already gone when the send happened: never sent twice after a crash
  await Bun.sleep(80);
  expect(sent).toEqual(["one", "two"]);
  expect(j.rows.size).toBe(0);
});

test("while the socket is away, what waits stays on record; it is sent once the socket is back", async () => {
  const j = memoryJournal();
  const sent: string[] = [];
  let up = false;
  const box = new Outbox((_c, m) => void sent.push(m.text), 10, 5, undefined, undefined, { journal: j.journal, ready: () => up });
  box.enqueue("ch", cmd("waiting"));
  await Bun.sleep(40);
  expect(sent).toEqual([]);
  expect(j.texts()).toEqual(["waiting"]);
  expect(j.state.takes).toBe(0);
  up = true;
  box.resume();
  await Bun.sleep(30);
  expect(sent).toEqual(["waiting"]);
  expect(j.rows.size).toBe(0);
});

test("a journal that can't record never stops chat: the message waits in memory and is still sent; said once", async () => {
  const j = memoryJournal();
  const sent: string[] = [];
  const warnings: string[] = [];
  const log = { warn: (event: string) => void warnings.push(event), info() {}, error() {}, child: () => log } as any;
  const box = new Outbox((_c, m) => void sent.push(m.text), 10, 5, log, undefined, { journal: j.journal });
  j.state.failAdd = true;
  box.enqueue("ch", cmd("a"));
  box.enqueue("ch", cmd("b"));
  await Bun.sleep(60);
  expect(sent).toEqual(["a", "b"]);
  expect(warnings).toEqual(["outbox.journal_failed"]);
  expect(j.state.adds).toBe(1); // the second message didn't wait on the journal at all
});

test("a record that can't be taken right now is tried again later, not sent on a guess; one that is already gone is not sent at all", async () => {
  const j = memoryJournal();
  const sent: string[] = [];
  const box = new Outbox((_c, m) => void sent.push(m.text), 10, 5, undefined, undefined, { journal: j.journal });
  j.state.failTake = true;
  box.enqueue("ch", cmd("held"));
  await Bun.sleep(40);
  expect(sent).toEqual([]);
  j.state.failTake = false;
  await Bun.sleep(1200);
  expect(sent).toEqual([]); // left alone for a while: a locked database makes every try wait with everything stopped
  expect(j.state.takes).toBe(1);
  await Bun.sleep(JOURNAL_BUSY_MS);
  expect(sent).toEqual(["held"]);

  // Two processes on one database read the same waiting messages back: each message is sent by exactly one of them.
  const shared = memoryJournal();
  const a: string[] = [];
  const b: string[] = [];
  const first = new Outbox((_c, m) => void a.push(m.text), 5, 50, undefined, undefined, { journal: shared.journal });
  const second = new Outbox((_c, m) => void b.push(m.text), 5, 50, undefined, undefined, { journal: shared.journal });
  for (let i = 0; i < 6; i++) {
    const at = Date.now();
    const row = shared.journal.add("ch", cmd(`m${i}`), at);
    first.enqueue("ch", cmd(`m${i}`), { row, at });
    second.enqueue("ch", cmd(`m${i}`), { row, at });
  }
  await Bun.sleep(150);
  expect([...a, ...b].sort()).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
  expect(shared.rows.size).toBe(0);
}, 15_000);

test("messages that are dropped (too many waiting, or too old) leave the record too", async () => {
  const j = memoryJournal();
  const box = new Outbox(() => false, 10, 2, undefined, undefined, { journal: j.journal, ready: () => false });
  for (let i = 0; i < 5; i++) box.enqueue("ch", cmd(`c${i}`));
  expect(j.texts()).toEqual(["c3", "c4"]);
  for (let i = 0; i < MAX_TIPS_WAITING + 3; i++) box.enqueue("ch", { kind: "tip", text: `t${i}` });
  expect(j.texts().filter((t) => t.startsWith("t"))).toHaveLength(MAX_TIPS_WAITING);

  const old = memoryJournal();
  const stale = new Outbox(() => false, 10, 5, undefined, undefined, { journal: old.journal, ready: () => false });
  const at = Date.now() - MAX_WAIT_MS - 1000;
  stale.enqueue("ch", cmd("too old"), { row: old.journal.add("ch", cmd("too old"), at), at });
  await Bun.sleep(30);
  expect(old.rows.size).toBe(0);
});

test("the store's record: taken by exactly one caller, kept per channel, removed with the channel, pruned by age", () => {
  const bot = createBot({ info: { name: "J", slug: "journal", command: "j", emoji: "📓", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands }, { config: { dbPath: ":memory:", publicUrl: "http://localhost" }, logSink: () => {} });
  const out = bot.rt.store.outgoing;
  const now = Date.now();
  const a = out.add("ch1", { kind: "whisper", text: "psst", to: "kat", important: true }, now);
  const b = out.add("ch1", { kind: "command", text: "pong" }, now);
  out.add("ch2", { kind: "tip", text: "old" }, now - MAX_WAIT_MS - 5000);
  expect(out.forChannel("ch1").map((r) => [r.kind, r.text, r.recipient, r.important])).toEqual([
    ["whisper", "psst", "kat", true],
    ["command", "pong", null, false],
  ]);
  const psst = { kind: "whisper", text: "psst", to: "kat", important: true };
  expect(out.take(a, "ch2", psst, now)).toBe(false); // not that channel's
  expect(out.take(a, "ch1", { ...psst, text: "something else" }, now)).toBe(false); // the row holds another message
  expect(out.take(a, "ch1", { ...psst, to: "bob" }, now)).toBe(false); // the same words, for someone else
  expect(out.take(a, "ch1", { kind: "command", text: "psst" }, now)).toBe(false); // the same words, for the whole chat
  expect(out.take(a, "ch1", { ...psst, important: false }, now)).toBe(false);
  expect(out.take(a, "ch1", psst, now + 1)).toBe(false); // queued at another moment
  expect(out.take(a, "ch1", psst, now)).toBe(true);
  expect(out.take(a, "ch1", psst, now)).toBe(false);
  expect(out.prune(MAX_WAIT_MS)).toBe(1);
  expect(out.removeChannel("ch1")).toBe(1);
  expect(out.count()).toBe(0);
  void b;
});

test("a row id that comes round again after a rollback never sends the rolled-back text or swallows the real message", async () => {
  // A handler says "A" inside its own transaction, which fails and is rolled back; then it says "B". The database
  // gives B the id A had.
  const j = memoryJournal();
  const sent: string[] = [];
  const box = new Outbox((_c, m) => void sent.push(m.text), 5, 50, undefined, undefined, { journal: j.journal });
  const at = Date.now();
  const rowA = j.journal.add("ch", cmd("A"), at);
  j.rows.delete(rowA); // rolled back
  j.rows.set(rowA, { channelId: "ch", msg: cmd("B"), at }); // the same id, another message
  box.enqueue("ch", cmd("A"), { row: rowA, at });
  box.enqueue("ch", cmd("B"), { row: rowA, at });
  await Bun.sleep(60);
  expect(sent).toEqual(["B"]);
  expect(j.rows.size).toBe(0);
});

test("when the journal fails for one channel's queue, the others don't each wait on it too", async () => {
  const j = memoryJournal();
  const sent: string[] = [];
  const journalPause = { until: 0 };
  const boxes = [1, 2, 3].map(() => new Outbox((_c, m) => void sent.push(m.text), 5, 50, undefined, undefined, { journal: j.journal, journalPause }));
  j.state.failAdd = true;
  boxes.forEach((box, i) => box.enqueue(`ch${i}`, cmd(`m${i}`)));
  await Bun.sleep(40);
  expect(sent.sort()).toEqual(["m0", "m1", "m2"]);
  expect(j.state.adds).toBe(1); // one try, one wait: not one per channel
});

test("a message dropped while the journal couldn't be touched loses its record as soon as it can be: a restart can't send it", async () => {
  const j = memoryJournal();
  const journalPause = { until: 0 };
  const warnings: string[] = [];
  const log = { warn: (event: string) => void warnings.push(event), info() {}, error() {}, child: () => log } as any;
  const a = new Outbox(() => false, 10, 2, log, undefined, { journal: j.journal, journalPause, ready: () => false });
  const b = new Outbox(() => false, 10, 2, log, undefined, { journal: j.journal, journalPause, ready: () => false });
  for (const text of ["c1", "c2"]) a.enqueue("chA", cmd(text));
  expect(j.texts()).toEqual(["c1", "c2"]);

  // Another channel's record fails: the journal is left alone for a while.
  j.state.failAdd = true;
  b.enqueue("chB", cmd("b1"));
  j.state.failAdd = false;
  // Meanwhile chA overflows and drops its oldest reply. Its row can't be deleted right now.
  a.enqueue("chA", cmd("c3"));
  expect(a.pending("chA")).toEqual(["c2", "c3"]);
  expect(j.texts()).toContain("c1");
  expect(warnings).toEqual(["outbox.journal_failed"]); // one outage, said once, whichever channel noticed

  // The database is still locked when the pause ends: the row stays, and the same outage isn't reported again.
  j.state.failTake = true;
  await Bun.sleep(JOURNAL_BUSY_MS + 300);
  expect(j.texts()).toContain("c1");
  expect(warnings).toEqual(["outbox.journal_failed"]);
  j.state.failTake = false;
  await Bun.sleep(JOURNAL_BUSY_MS + 300);
  expect(j.texts()).not.toContain("c1"); // gone: nothing can read it back and send it
  expect(j.texts()).toContain("c2");
  a.clear();
  b.clear();
}, 25_000);
