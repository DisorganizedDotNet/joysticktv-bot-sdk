import { afterEach, expect, test } from "bun:test";
import { createBot, defineCommands, text, type BotOptions } from "../src";
import { loadConfig } from "../src/runtime/config";
import { Gateway, STALE_MS, type OAuth } from "../src/joystick/client";
import { createLogger, errorFields, fieldValue, formatLine, MAX_FRAMES, MAX_VALUE, type LogLevel } from "../src/telemetry/log";
import { Outbox } from "../src/runtime/outbox";
import type { Install, Store } from "../src/storage/store";
import { testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;

/** Parses one JSON line; values as strings (nested values as their JSON), so tests compare one way. */
function parse(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(JSON.parse(line) as Record<string, unknown>)) out[k] = v !== null && typeof v === "object" ? JSON.stringify(v) : String(v);
  return out;
}

function capture() {
  const lines: { level: LogLevel; line: string }[] = [];
  return { lines, sink: (level: LogLevel, line: string) => void lines.push({ level, line }) };
}

test("values keep their JSON type; long strings and big nested values are cut; a line is always one line", () => {
  expect(fieldValue("gateway.connected")).toBe("gateway.connected");
  expect(fieldValue(3)).toBe(3);
  expect(fieldValue(true)).toBe(true);
  expect(fieldValue({ type: "tipped", data: { who: "string(5)" } })).toEqual({ type: "tipped", data: { who: "string(5)" } });
  expect(String(fieldValue("x".repeat(MAX_VALUE + 50))).length).toBeLessThan(MAX_VALUE + 5);
  expect(typeof fieldValue({ big: "y".repeat(MAX_VALUE * 5) })).toBe("string");
  const line = formatLine("info", { bot: "b" }, "e", "say \"hi\"\na\tb\u0001", {});
  expect(line).not.toContain("\n");
  expect(JSON.parse(line).msg).toBe("say \"hi\"\na\tb\u0001");
});

test("a line is level, bot, fixed fields, event, fields, msg, then the error; empty fields are left out", () => {
  const line = formatLine("info", { bot: "test-bot", install: 3 }, "gateway.connected", "connected to Joystick gateway", { channel: "abc", gone: undefined, none: null });
  expect(line).toBe('{"level":"info","bot":"test-bot","install":3,"event":"gateway.connected","channel":"abc","msg":"connected to Joystick gateway"}');
  expect(parse(line)).toEqual({ level: "info", bot: "test-bot", install: "3", event: "gateway.connected", channel: "abc", msg: "connected to Joystick gateway" });
});

test("errors keep their name, message, primitive own properties, cause and stack frames, on one line", () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly detail: object,
    ) {
      super("Joystick API GET /x failed: 500");
      this.name = "ApiError";
    }
  }
  const e = new ApiError(500, { nested: true });
  (e as any).cause = new TypeError("socket hang up");
  const f = errorFields(e);
  expect(f.err).toBe("ApiError: Joystick API GET /x failed: 500");
  expect(f.err_status).toBe(500);
  expect(f.err_detail).toBeUndefined(); // objects are skipped
  expect(f.cause).toBe("TypeError: socket hang up");
  const frames = String(f.stack).split("\n");
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.length).toBeLessThanOrEqual(MAX_FRAMES);
  expect(frames.every((l) => l.startsWith("at "))).toBe(true);

  const line = formatLine("error", { bot: "b" }, "tick.failed", "tick failed", {}, e);
  expect(line).not.toContain("\n");
  expect(parse(line).stack).toBe(f.stack as string);
  expect(errorFields("plain").err).toBe("plain");
  expect(errorFields({ code: 1 }).err).toBe('{"code":1}');
});

test("info goes to stdout's level, warn and error to theirs; child loggers add fields; a throwing sink is ignored", () => {
  const { lines, sink } = capture();
  const log = createLogger("other-bot", {}, sink).child({ install: 7 });
  log.info("a", "one");
  log.warn("b", "two", { n: 1 });
  log.error("c", "three", {}, new Error("x"));
  expect(lines.map((l) => l.level)).toEqual(["info", "warn", "error"]);
  expect(lines.every((l) => parse(l.line).bot === "other-bot" && parse(l.line).install === "7")).toBe(true);
  expect(() => createLogger("x", {}, () => { throw new Error("disk full"); }).info("a", "b")).not.toThrow();
});

// ---------- the SDK's own lines ----------

function makeBot(opts: BotOptions) {
  return createBot(
    {
      info: { name: "Echo", slug: "echo", command: "echo", emoji: "🔊", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write"],
      migrationsFolder: MIGRATIONS,
      commands: defineCommands({ status: { what: "Status" }, say: { what: "Repeats", args: [text("words")], reply: "chat" }, boom: { what: "Throws", reply: "chat" } }, { overlay: false }),
      handlers: {
        status: () => {},
        say: (ctx, { words }) => ctx.reply(`${words}`),
        boom: () => {
          throw new Error("kaboom");
        },
      },
      onTip: (ctx, tip) => ctx.say(`thanks ${tip.username}`),
    },
    opts,
  );
}

test("handler errors and the heartbeat are logged with counts and ids, never usernames, chat or tip text", () => {
  const { lines, sink } = capture();
  const t = testBot((o) => makeBot({ ...o, logSink: sink }), { config: { logRawTips: true } });
  const SECRET_USER = "VerySecretViewer";
  const SECRET_TEXT = "my private words";
  t.chat(SECRET_USER, `!echo say ${SECRET_TEXT}`);
  t.chat(SECRET_USER, "hello there friends");
  t.chat(SECRET_USER, "!echo boom");
  t.tip(SECRET_USER, 50, { id: "tip-1", message: "Private Tip Menu Item" });
  t.tip(SECRET_USER, 50, { id: "tip-1", message: "Private Tip Menu Item" }); // a duplicate
  t.presence(SECRET_USER);
  t.streamEvent("followed", { who: SECRET_USER });
  t.bot.handleEvent({ type: "something_new", data: { who: SECRET_USER } }); // no channel: nothing can handle it
  t.bot.heartbeat();
  t.bot.heartbeat();

  const all = lines.map((l) => l.line).join("\n");
  expect(all).not.toContain(SECRET_USER);
  expect(all).not.toContain(SECRET_TEXT);
  expect(all).not.toContain("hello there");
  expect(all).not.toContain("Private Tip");

  const failed = lines.map((l) => ({ level: l.level, f: parse(l.line) })).find((l) => l.f.event === "handler.failed")!;
  expect(failed.level).toBe("error");
  expect(failed.f).toMatchObject({ bot: "echo", channel: t.CHANNEL, where: "!echo boom", err: "Error: kaboom" });
  expect(failed.f.stack).toContain("at ");

  const shapes = lines.map((l) => parse(l.line)).filter((f) => f.event === "event.shape");
  expect(shapes.length).toBeGreaterThan(0);
  expect(shapes[0]!.shape).toContain("string(");

  const beats = lines.map((l) => parse(l.line)).filter((f) => f.event === "bot.heartbeat");
  expect(beats).toHaveLength(2);
  expect(beats[0]).toMatchObject({ installs: "0", connected: "0", chats: "3", commands: "2", tips: "1", tips_dup: "1", presence: "1", stream_events: "1", unknown_events: "1", handler_errors: "1" });
  expect(Number(beats[0]!.rss_mb)).toBeGreaterThan(0);
  // Counts start again after each heartbeat.
  expect(beats[1]).toMatchObject({ chats: "0", tips: "0", handler_errors: "0" });
});

test("a message for a channel without a gateway is logged by kind, never by text", () => {
  const { lines, sink } = capture();
  const bot = makeBot({ logSink: sink, config: { dbPath: ":memory:", publicUrl: "https://bot.test", logRawTips: false } });
  bot.rt.say("ch9", "a private control link", "whisper", "SomeMod");
  const f = parse(lines.at(-1)!.line);
  expect(f).toMatchObject({ level: "warn", event: "send.dropped_no_gateway", channel: "ch9", kind: "whisper" });
  expect(lines.at(-1)!.line).not.toContain("private");
  expect(lines.at(-1)!.line).not.toContain("SomeMod");
});

test("the outbox logs stale drops as a count through its logger", async () => {
  const { lines, sink } = capture();
  const box = new Outbox(() => false, 10, 5, createLogger("echo", {}, sink));
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    box.enqueue("c", { kind: "whisper", text: "secret link", to: "mod" });
    now += 3 * 60_000;
    await Bun.sleep(1100);
  } finally {
    Date.now = realNow;
    box.clear();
  }
  const f = parse(lines[0]!.line);
  expect(f).toMatchObject({ level: "warn", event: "outbox.dropped_stale", channel: "c", count: "1" });
  expect(lines[0]!.line).not.toContain("secret");
});

// ---------- gateway connect / disconnect ----------

class FakeSocket {
  static last?: FakeSocket;
  static OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number; reason: string }) => void;
  onerror?: () => void;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {}
  emit(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const RealSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = RealSocket;
});

test("the gateway logs connects and disconnects with its install id, close code and time connected, never the token", async () => {
  globalThis.WebSocket = FakeSocket as any;
  const { lines, sink } = capture();
  const install = { id: 42, channelId: "ch1", accessToken: "TOKEN-SHOULD-NOT-APPEAR", refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 } as Install;
  const gw = new Gateway({
    install,
    oauth: {} as OAuth,
    store: {} as Store,
    config: { ...loadConfig({ dbPath: ":memory:" }), sendIntervalMs: 10 },
    tag: "test-bot",
    log: createLogger("test-bot", {}, sink),
    onEvent: () => {},
    onRevoked: () => {},
  });
  gw.start();
  await Bun.sleep(0);
  const ws = FakeSocket.last!;
  ws.emit({ type: "welcome" });
  ws.emit({ type: "confirm_subscription" });
  expect(gw.connected).toBe(true);
  ws.emit({ type: "disconnect", reason: "server_restart", reconnect: true });
  ws.readyState = 3;
  ws.onclose!({ code: 1006, reason: "" });
  expect(gw.connected).toBe(false);
  gw.stop();

  const fields: Record<string, string>[] = lines.map((l) => ({ ...parse(l.line), level: l.level }));
  expect(fields.find((f) => f.event === "gateway.connected")).toMatchObject({ level: "info", bot: "test-bot", install: "42" });
  expect(fields.find((f) => f.event === "gateway.server_disconnect")).toMatchObject({ level: "warn", reason: "server_restart", reconnect: "true" });
  const closed = fields.find((f) => f.event === "gateway.disconnected")!;
  expect(closed).toMatchObject({ level: "warn", install: "42", code: "1006", connected_s: "0", reconnect_ms: "1000" });
  expect(lines.map((l) => l.line).join("\n")).not.toContain("TOKEN-SHOULD-NOT-APPEAR");
});

test("a socket that goes quiet is dropped and replaced, even if it never closes (a half-open connection)", async () => {
  globalThis.WebSocket = FakeSocket as any;
  const { lines, sink } = capture();
  const install = { id: 7, channelId: "ch1", accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 } as Install;
  const events: any[] = [];
  const gw = new Gateway({
    install,
    oauth: {} as OAuth,
    store: {} as Store,
    config: { ...loadConfig({ dbPath: ":memory:" }), sendIntervalMs: 10 },
    tag: "test-bot",
    log: createLogger("test-bot", {}, sink),
    onEvent: (ev) => events.push(ev),
    onRevoked: () => {},
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    gw.start();
    await Bun.sleep(0);
    const first = FakeSocket.last!;
    first.emit({ type: "welcome" });
    first.emit({ type: "confirm_subscription" });
    // Pings keep it alive, however long it runs.
    for (let i = 0; i < 4; i++) {
      now += STALE_MS - 1000;
      first.emit({ type: "ping", message: now });
      gw.checkStale();
    }
    expect(FakeSocket.last).toBe(first);
    expect(gw.connected).toBe(true);
    // Then nothing: the router dropped the connection, and the socket never reports a close.
    now += STALE_MS;
    gw.checkStale();
    expect(gw.connected).toBe(false);
    first.emit({ message: { type: "new_message" } }); // anything late on the dead socket is ignored
    expect(events).toEqual([]);
    gw.checkStale(); // once is enough: it isn't dropped twice while the reconnect waits
    await Bun.sleep(1100); // the first reconnect waits 1s
    const second = FakeSocket.last!;
    expect(second).not.toBe(first);
    second.emit({ type: "welcome" });
    second.emit({ type: "confirm_subscription" });
    expect(gw.connected).toBe(true);
  } finally {
    Date.now = realNow;
    gw.stop();
  }
  const fields: Record<string, string>[] = lines.map((l) => ({ ...parse(l.line), level: l.level }));
  expect(fields.filter((f) => f.event === "gateway.stale")).toEqual([
    expect.objectContaining({ level: "warn", install: "7", subscribed: "true" }),
  ]);
  expect(fields.find((f) => f.event === "gateway.disconnected")).toMatchObject({ level: "warn", code: "4001", reason: "stale", reconnect_ms: "1000" });
});

test("a connection that never gets its welcome is retried too", async () => {
  globalThis.WebSocket = FakeSocket as any;
  const install = { id: 8, channelId: "ch1", accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 } as Install;
  const gw = new Gateway({
    install,
    oauth: {} as OAuth,
    store: {} as Store,
    config: { ...loadConfig({ dbPath: ":memory:" }), sendIntervalMs: 10 },
    tag: "test-bot",
    log: createLogger("test-bot", {}, () => {}),
    onEvent: () => {},
    onRevoked: () => {},
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    gw.start();
    await Bun.sleep(0);
    const first = FakeSocket.last!;
    now += STALE_MS - 1;
    gw.checkStale();
    await Bun.sleep(0);
    expect(FakeSocket.last).toBe(first);
    now += 1;
    gw.checkStale();
    await Bun.sleep(1100);
    expect(FakeSocket.last).not.toBe(first);
  } finally {
    Date.now = realNow;
    gw.stop();
  }
});
