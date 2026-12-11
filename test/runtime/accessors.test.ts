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

test("downtime: how long the bot was down before this run, from when the last run was seen alive", () => {
  const path = join(tmpdir(), `downtime-${crypto.randomUUID()}.sqlite`);
  let now = 1_000_000;
  const clock = { now: () => now };
  const make = () => createBot({ info, scopes: [], ...minimalCommands } as any, { clock, config: { dbPath: path, publicUrl: "http://localhost", port: 0 }, logSink: () => {} });
  const exit = () => {};
  try {
    const a = make();
    a.start();
    expect(a.rt.downtime()).toBeNull(); // the first run
    a.stop();
    a.db.$client.close();
    now += 60_000; // down a minute
    const b = make();
    b.start();
    expect(b.rt.downtime()).toEqual({ from: 1_000_000, to: 1_060_000 });
    b.stop();
    b.db.$client.close();
    now += 1000; // a quick restart
    const c = make();
    c.start();
    expect(c.rt.downtime()).toBeNull();
    c.stop();
    c.db.$client.close();
    void exit;
  } finally {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  }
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
