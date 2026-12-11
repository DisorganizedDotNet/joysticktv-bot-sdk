// What the SDK knows about a channel and the bot's own run, so bots don't keep their own copies.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing";
import { startTelemetry } from "../../src/telemetry/otel";

const info = { name: "Acc", slug: "acc", emoji: "🧭", operatorName: "Test", contactEmail: "" };

test("the channel owner's name, the whisper permission and the pause switch come from the SDK", async () => {
  const t = testBot((o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands, control: { web: true } } as any, { ...o, logSink: () => {} }));
  t.install();
  expect(t.bot.rt.streamerName(t.CHANNEL)).toBeNull();
  t.chat("viewer", "hello", { streamer: "TheStreamer" } as any);
  expect(t.bot.rt.streamerName(t.CHANNEL)).toBe("TheStreamer");
  expect(t.bot.rt.canWhisper(t.CHANNEL)).toBe(false);
  t.allowWhispers();
  expect(t.bot.rt.canWhisper(t.CHANNEL)).toBe(true);
  expect(t.bot.rt.isPaused(t.CHANNEL)).toBe(false);
  await t.bot.rt.control.run(t.CHANNEL, { role: "streamer", via: "web" }, "pause");
  expect(t.bot.rt.isPaused(t.CHANNEL)).toBe(true);
});

test("onPauseChange runs when the bot is paused or resumed, once per change", async () => {
  const seen: [string, boolean][] = [];
  const t = testBot((o: BotOptions) =>
    createBot({ info, scopes: [], ...minimalCommands, control: { web: true }, onPauseChange: (ctx: { channelId: string }, paused: boolean) => void seen.push([ctx.channelId, paused]) } as any, { ...o, logSink: () => {} }),
  );
  t.install();
  const run = (a: string) => t.bot.rt.control.run(t.CHANNEL, { role: "streamer", via: "web" }, a);
  await run("pause");
  await run("pause"); // already paused: no change
  await run("resume");
  expect(seen).toEqual([[t.CHANNEL, true], [t.CHANNEL, false]]);
});

test("the install epoch changes with a reinstall or a replaced secret, and is null without an install", async () => {
  const t = testBot((o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands, control: { web: true } } as any, { ...o, logSink: () => {} }));
  expect(t.bot.rt.installEpoch(t.CHANNEL)).toBeNull();
  t.install();
  const first = t.bot.rt.installEpoch(t.CHANNEL)!;
  expect(first).toMatch(/^[0-9a-f]{12}$/);
  expect(t.bot.rt.installEpoch(t.CHANNEL)).toBe(first); // stable
  expect(first).not.toContain(t.secret().slice(0, 6));
  await t.bot.rt.control.run(t.CHANNEL, { role: "streamer", via: "web" }, "access.replace");
  expect(t.bot.rt.installEpoch(t.CHANNEL)).not.toBe(first);
});

test("downtime: from when the last run was last seen alive to when this one was created; null on the very first run", () => {
  const path = join(tmpdir(), `downtime-${crypto.randomUUID()}.sqlite`);
  let now = 1_000_000;
  const clock = { now: () => now };
  const make = () => createBot({ info, scopes: [], ...minimalCommands } as any, { clock, config: { dbPath: path, publicUrl: "http://localhost", port: 0 }, logSink: () => {} });
  try {
    const a = make();
    expect(a.rt.downtime()).toBeNull(); // the very first run
    a.start();
    now += 2000;
    a.stop(); // a clean stop records when it was last alive... as does the running bot every second
    a.rt.store.meta.set("last_alive_at", now);
    a.db.$client.close();
    now += 60_000; // down a minute
    const b = make();
    expect(b.rt.downtime()).toEqual({ from: 1_002_000, to: 1_062_000 });
    b.db.$client.close();
  } finally {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  }
});

test("testBot: live() acts as Joystick's stream status (streams start and end), and advance() keeps the bot alive", () => {
  const ends: number[] = [];
  const t = testBot((o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands, onStreamEnd: (_c: unknown, s: { number: number }) => void ends.push(s.number) } as any, { ...o, logSink: () => {} }));
  t.install();
  t.live(true);
  expect(t.bot.rt.streams.current(t.CHANNEL)).toMatchObject({ number: 1, endedAt: null });
  t.advance(60);
  t.live(false);
  expect(ends).toEqual([1]);
  expect(t.bot.rt.store.meta.get("last_alive_at")).toBe(t.bot.rt.clock.now());
});

test("startTelemetry does nothing without an endpoint, and can be turned off", async () => {
  const off = startTelemetry({ serviceName: "acc", env: {} });
  expect(off.on).toBe(false);
  await off.flush();
  expect(startTelemetry({ serviceName: "acc", env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", OTEL_SDK_DISABLED: "true" } }).on).toBe(false);
});

test("the owner's name is learned from both chat shapes: new_message names them, ChatMessage marks their own messages", () => {
  const t = testBot((o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands } as any, { ...o, logSink: () => {} }));
  t.install();
  t.bot.handleEvent({ event: "ChatMessage", id: "v1", channelId: t.CHANNEL, text: "hi", author: { username: "viewer" } });
  expect(t.bot.rt.streamerName(t.CHANNEL)).toBeNull(); // a viewer's message names nobody
  t.bot.handleEvent({ event: "ChatMessage", id: "s1", channelId: t.CHANNEL, text: "hello", author: { username: "HostName", isStreamer: true } });
  expect(t.bot.rt.streamerName(t.CHANNEL)).toBe("HostName");
});

test("testBot's rest option answers the bot's REST calls, with the channel its token carries", async () => {
  const calls: unknown[] = [];
  const t = testBot((o: BotOptions) => createBot({ info, scopes: [], ...minimalCommands } as any, { ...o, logSink: () => {} }), {
    rest: (call) => (calls.push(call), call.path.startsWith("/tip-menus") ? { data: [{ id: 1 }] } : undefined),
  });
  t.install();
  expect(await t.bot.rt.joystick(t.CHANNEL).tipMenus.list()).toEqual({ data: [{ id: 1 }] } as any);
  expect(calls).toEqual([{ channelId: t.CHANNEL, method: "GET", path: "/tip-menus", body: undefined }]);
  await expect(t.bot.rt.joystickApi(t.CHANNEL, "GET", "/followers")).rejects.toThrow("404");
});
