// Who is in each channel's stream: kept by the SDK from Joystick's enter and leave events, so bots don't keep their own.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing";

const info = { name: "Pres", slug: "pres", emoji: "👀", operatorName: "Test", contactEmail: "" };
const HOUR = 3_600_000;
const make = (extra: Record<string, unknown> = {}) => (o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands, ...extra } as any, { ...o, logSink: () => {} });

test("arriving and leaving: who's here, since when; a leave says how long they were here", () => {
  const seen: { username: string; joined: boolean; since: number | null | undefined }[] = [];
  const t = testBot(make({ onPresence: (_c: unknown, p: any) => void seen.push({ username: p.username, joined: p.joined, since: p.since }) }));
  t.install();
  const start = t.bot.rt.clock.now();
  t.presence("Kat");
  t.advance(60);
  t.presence("Bob");
  expect(t.bot.rt.presence.here(t.CHANNEL).map((p) => [p.username, p.since])).toEqual([["Kat", start], ["Bob", start + 60_000]]);
  t.advance(60);
  t.presence("Kat", false);
  expect(t.bot.rt.presence.here(t.CHANNEL).map((p) => p.username)).toEqual(["Bob"]);
  expect(seen).toEqual([
    { username: "Kat", joined: true, since: start },
    { username: "Bob", joined: true, since: start + 60_000 },
    { username: "Kat", joined: false, since: start },
  ]);
});

test("a second arrival keeps the first time; chat and tips are signs they're still here; stale presence stops counting", () => {
  const t = testBot(make());
  t.install();
  const start = t.bot.rt.clock.now();
  t.presence("Kat");
  t.advance(600);
  t.presence("Kat"); // Joystick says they arrived again: same presence
  expect(t.bot.rt.presence.of(t.CHANNEL, "kat")).toMatchObject({ since: start, lastSeenAt: start + 600_000 });
  t.advance(11 * 3600);
  t.chat("Kat", "still here");
  t.advance(11 * 3600); // 11 h after the chat: still counts
  expect(t.bot.rt.presence.of(t.CHANNEL, "Kat")).not.toBeNull();
  t.advance(2 * 3600); // 13 h after the last sign, no leave ever came
  expect(t.bot.rt.presence.of(t.CHANNEL, "Kat")).toBeNull();
  expect(t.bot.rt.presence.here(t.CHANNEL)).toEqual([]);
  t.presence("Kat"); // back after it went stale: a new presence
  expect(t.bot.rt.presence.of(t.CHANNEL, "Kat")!.since).toBe(t.bot.rt.clock.now());
  void HOUR;
});

test("here() leaves out the channel's owner; the bot leaving the channel forgets who was there", () => {
  const t = testBot(make());
  t.install();
  t.chat("viewer", "hi", { streamer: "Host" } as any);
  t.presence("Host");
  t.presence("Kat");
  expect(t.bot.rt.presence.here(t.CHANNEL).map((p) => p.username)).toEqual(["Kat"]);
  expect(t.bot.rt.presence.of(t.CHANNEL, "Host")).not.toBeNull();
  t.bot.revoke(t.CHANNEL);
  expect(t.bot.rt.presence.of(t.CHANNEL, "Kat")).toBeNull();
});

test("streams.forActivity: the stream on, or one that ended in the last 15 minutes; null while offline", () => {
  const t = testBot(make());
  t.install();
  expect(t.bot.rt.streams.forActivity(t.CHANNEL)).toBeNull();
  t.streamEvent("started");
  expect(t.bot.rt.streams.forActivity(t.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  t.advance(3600);
  t.streamEvent("stream_ending");
  t.advance(14 * 60);
  expect(t.bot.rt.streams.forActivity(t.CHANNEL)?.number).toBe(1); // goodbyes still count
  t.advance(2 * 60);
  expect(t.bot.rt.streams.forActivity(t.CHANNEL)).toBeNull();
});

test("here() reads the channel's row once, however many are watching", () => {
  const t = testBot(make());
  t.install();
  t.chat("viewer", "hi", { streamer: "Host" } as any);
  for (let i = 0; i < 40; i++) t.presence(`V${i}`);
  const client = t.bot.db.$client as any;
  const realQuery = client.query.bind(client);
  const realPrepare = client.prepare.bind(client);
  let reads = 0;
  client.query = (q: string) => (/channel_settings/.test(q) && /select/i.test(q) && reads++, realQuery(q));
  client.prepare = (q: string) => (/channel_settings/.test(q) && /select/i.test(q) && reads++, realPrepare(q));
  try {
    expect(t.bot.rt.presence.here(t.CHANNEL)).toHaveLength(40);
  } finally {
    client.query = realQuery;
    client.prepare = realPrepare;
  }
  expect(reads).toBeLessThanOrEqual(1);
});
