import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, type BotOptions, type StreamSession } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";

// A bot that records the stream hooks it gets, and what rt.streams says at that moment.
function makeTracker(log: string[]) {
  return (opts: BotOptions) => {
    const bot = createBot(
      {
        info: { name: "Streams", slug: "streams", emoji: "📺", operatorName: "T", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        onStreamStart: (ctx, s: StreamSession) => log.push(`start #${s.number} current=#${bot.rt.streams.current(ctx.channelId)?.number}`),
        onStreamEnd: (_ctx, s: StreamSession) => log.push(`end #${s.number} at=${s.endedAt !== null}`),
        onLiveStatus: (ctx, live) => log.push(`status ${live} current=#${bot.rt.streams.current(ctx.channelId)?.number}`),
      },
      opts,
    );
    return bot;
  };
}
const event = (type: string, id: string, channel = "ch1") => ({ v: 2, type, id, channel_id: channel, text: "", data: {} });

test("start and end events open and close numbered streams, once each", () => {
  const log: string[] = [];
  const t = testBot(makeTracker(log));
  t.install();
  expect(t.bot.rt.streams.current(t.CHANNEL)).toBeNull();
  t.bot.handleEvent(event("started", "e1"));
  t.bot.handleEvent(event("started", "e2")); // a second start-like event for the same stream
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  t.advance(3600);
  t.bot.handleEvent(event("stream_ending", "e3"));
  t.bot.handleEvent(event("ended", "e4")); // Joystick sends both
  expect(t.bot.rt.streams.current(t.CHANNEL)?.endedAt).not.toBeNull();
  t.advance(3600);
  t.bot.handleEvent(event("started", "e5"));
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 2, endedAt: null });
  expect(log).toEqual(["start #1 current=#1", "end #1 at=true", "start #2 current=#2"]);
});

test("Joystick's status catches up a missed start or end, but not a stale 'live' right after an end", () => {
  const log: string[] = [];
  const t = testBot(makeTracker(log));
  t.install();
  t.bot.applyLiveStatus(t.CHANNEL, true); // live, and the bot heard no start event
  expect(log).toEqual(["start #1 current=#1", "status true current=#1"]);
  t.bot.handleEvent(event("ended", "e1"));
  t.advance(60);
  t.bot.applyLiveStatus(t.CHANNEL, false);
  t.bot.applyLiveStatus(t.CHANNEL, true); // status lagging behind the end event: not a new stream
  expect(t.bot.rt.streams.current(t.CHANNEL)?.number).toBe(1);
  t.advance(20 * 60);
  t.bot.applyLiveStatus(t.CHANNEL, false);
  t.bot.applyLiveStatus(t.CHANNEL, true); // long after: a stream whose start event was missed
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 2, endedAt: null });
  t.bot.applyLiveStatus(t.CHANNEL, false); // its end was missed too
  expect(t.bot.rt.streams.current(t.CHANNEL)?.endedAt).not.toBeNull();
  expect(log.filter((l) => !l.startsWith("status"))).toEqual(["start #1 current=#1", "end #1 at=true", "start #2 current=#2", "end #2 at=true"]);
});

test("a start event long after the open stream began means its end was missed: that one ends, a new one starts", () => {
  const log: string[] = [];
  const t = testBot(makeTracker(log));
  t.install();
  t.bot.handleEvent(event("started", "e1"));
  t.advance(6 * 3600);
  t.bot.handleEvent(event("started", "e2"));
  expect(log).toEqual(["start #1 current=#1", "end #1 at=true", "start #2 current=#2"]);
});

test("a start soon after the end resumes that stream (a dropped connection): same number, started again", () => {
  const log: string[] = [];
  const t = testBot(makeTracker(log));
  t.install();
  t.bot.handleEvent(event("started", "e1"));
  t.advance(3600);
  t.bot.handleEvent(event("ended", "e2"));
  t.advance(5 * 60);
  t.bot.handleEvent(event("started", "e3")); // back within the grace: the same stream
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  t.advance(3600);
  t.bot.handleEvent(event("ended", "e4"));
  // A missed start: status says live after its lag, still within the grace.
  t.advance(12 * 60);
  t.bot.applyLiveStatus(t.CHANNEL, false);
  t.bot.applyLiveStatus(t.CHANNEL, true);
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  t.bot.handleEvent(event("ended", "e5"));
  t.advance(16 * 60);
  t.bot.handleEvent(event("started", "e6")); // past the grace: a new stream
  expect(t.bot.rt.streams.current(t.CHANNEL)?.number).toBe(2);
  expect(log.filter((l) => !l.startsWith("status"))).toEqual([
    "start #1 current=#1",
    "end #1 at=true",
    "start #1 current=#1",
    "end #1 at=true",
    "start #1 current=#1",
    "end #1 at=true",
    "start #2 current=#2",
  ]);
});

const dir = mkdtempSync(join(tmpdir(), "sdk-streams-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a restart mid-stream carries on in the same stream: no second start", () => {
  const dbPath = join(dir, "restart.sqlite");
  const log: string[] = [];
  const a = testBot(makeTracker(log), { config: { dbPath } });
  a.install();
  a.bot.handleEvent(event("started", "e1"));
  a.bot.db.$client.close();
  const b = testBot(makeTracker(log), { config: { dbPath } });
  b.bot.applyLiveStatus(b.CHANNEL, true); // the first status check after the restart
  expect(b.bot.rt.streams.current(b.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  expect(log.filter((l) => l.startsWith("start"))).toEqual(["start #1 current=#1"]);
});

test("removing the bot ends the stream; nothing is recorded for a channel without an install", async () => {
  const log: string[] = [];
  const t = testBot(makeTracker(log));
  t.install();
  t.bot.handleEvent(event("started", "e1"));
  await t.bot.rt.uninstall(t.CHANNEL);
  expect(t.bot.rt.streams.current(t.CHANNEL)?.endedAt).not.toBeNull();
  expect(log).toContain("end #1 at=true");
  t.bot.handleEvent(event("started", "e2", "elsewhere"));
  expect(t.bot.rt.streams.current("elsewhere")).toBeNull();
});

test("removing the bot ends the stream while onStreamEnd can still see who was watching; then presence goes", async () => {
  const seen: string[][] = [];
  let bot!: ReturnType<typeof createBot>;
  const t = testBot((opts: BotOptions) => {
    bot = createBot(
      {
        info: { name: "Streams", slug: "streams", emoji: "📺", operatorName: "T", contactEmail: "" },
        scopes: [],
        ...minimalCommands,
        onStreamEnd: (ctx) => seen.push(bot.rt.presence.here(ctx.channelId).map((p) => p.username)),
      },
      opts,
    );
    return bot;
  });
  t.install();
  t.bot.handleEvent(event("started", "e1"));
  t.presence("Kat");
  await t.bot.rt.uninstall(t.CHANNEL);
  expect(seen).toEqual([["Kat"]]);
  expect(t.bot.rt.presence.here(t.CHANNEL)).toEqual([]);
});

test("isStreamer: the channel owner as chat names them, any case; nobody before any chat", () => {
  const t = testBot(makeTracker([]));
  t.install();
  expect(t.bot.rt.isStreamer(t.CHANNEL, "Host")).toBe(false);
  t.chat("Kat", "hello");
  expect(t.bot.rt.isStreamer(t.CHANNEL, "host")).toBe(true);
  expect(t.bot.rt.isStreamer(t.CHANNEL, " HOST ")).toBe(true);
  expect(t.bot.rt.isStreamer(t.CHANNEL, "Kat")).toBe(false);
});
