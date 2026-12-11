import { expect, test } from "bun:test";
import { Glob } from "bun";
import { createLogger, LOG_GROUPS, LOG_WORDS, parseLogLevel, sdkLog, type LogLevel } from "../../src/telemetry/log";
import { testBot } from "../../src/testing/test-bot";
import { createBot, wordCommands, text, type BotOptions } from "../../src";

function capture() {
  const lines: { level: LogLevel; event: string; [k: string]: unknown }[] = [];
  return { lines, sink: (level: LogLevel, line: string) => void lines.push({ level, ...JSON.parse(line) }) };
}

test("a logger writes its level and above; info by default", () => {
  const { lines, sink } = capture();
  const log = createLogger("b", {}, sink);
  log.debug("x.debugged", "d");
  log.info("x.infoed", "i");
  log.warn("x.warned", "w");
  expect(lines.map((l) => l.event)).toEqual(["x.infoed", "x.warned"]);

  const all = capture();
  const dbg = createLogger("b", {}, all.sink, undefined, "debug").child({ install: 1 });
  dbg.debug("x.debugged", "d");
  expect(all.lines).toEqual([expect.objectContaining({ level: "debug", event: "x.debugged", install: 1 })]);

  const quiet = capture();
  const err = createLogger("b", {}, quiet.sink, undefined, "error");
  err.info("x.a", "a");
  err.warn("x.b", "b");
  err.error("x.c", "c");
  expect(quiet.lines.map((l) => l.event)).toEqual(["x.c"]);
});

test("LOG_LEVEL is read loosely and falls back to info", () => {
  expect(parseLogLevel("debug")).toBe("debug");
  expect(parseLogLevel(" WARN ")).toBe("warn");
  expect(parseLogLevel("verbose")).toBe("info");
  expect(parseLogLevel(undefined)).toBe("info");
  expect(parseLogLevel("")).toBe("info");
});

test("an SDK log is named group.name; a logger without debug skips debug lines instead of failing", () => {
  const { lines, sink } = capture();
  sdkLog(createLogger("b", {}, sink, undefined, "debug"), "gateway").debug("token_refreshed", "m");
  expect(lines[0]).toMatchObject({ level: "debug", event: "gateway.token_refreshed" });
  const old = { info() {}, warn() {}, error() {}, child() { return old; } } as any;
  expect(() => sdkLog(old, "tip").debug("handled", "m")).not.toThrow();
});

// Every name the SDK writes, read from its source: `logs.<group>.<level>("<name>"` and the few written whole.
test("every SDK log name is a known group, then an optional thing, then one of the known words", async () => {
  const names = new Set<string>();
  for await (const file of new Glob("src/**/*.ts").scan(".")) {
    const src = await Bun.file(file).text();
    for (const m of src.matchAll(/\b(?:logs\??\.(\w+)|out\??|sent\??|sdkLog\([^)]*"(\w+)"\))\.(?:debug|info|warn|error)\(\s*"([a-z_]+)"/g)) {
      const group = m[1] ?? m[2] ?? (m[0].startsWith("sent") ? "send" : "outbox");
      names.add(`${group}.${m[3]}`);
    }
    for (const m of src.matchAll(/(?<!rt\.)\blog\.(?:debug|info|warn|error)\(\s*"([a-z_]+\.[a-z_.]+)"/g)) names.add(m[1]!);
    for (const m of src.matchAll(/event: "([a-z_]+\.[a-z_]+)"/g)) names.add(m[1]!);
  }
  expect(names.size).toBeGreaterThan(80);
  const words = `(?:${LOG_WORDS.join("|")})`;
  const shape = new RegExp(`^(?:${LOG_GROUPS.join("|")})\\.(?:[a-z]+(?:_[a-z]+)*_)?${words}$`);
  expect([...names].filter((n) => !shape.test(n))).toEqual([]);
});

function makeBot(opts: BotOptions) {
  return createBot(
    {
      info: { name: "Echo", slug: "echo", emoji: "🔊", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write"],
      commands: wordCommands("echo", { say: { what: "Repeats", args: [text("words")], reply: "chat" } }),
      handlers: { say: (ctx, { words }) => ctx.reply(`${words}`) },
      onTip: () => {},
    },
    opts,
  );
}

test("at debug, every event is logged with its fields' types (never values), and routine successes each get a line", () => {
  const { lines, sink } = capture();
  const t = testBot((o) => makeBot({ ...o, logSink: sink }), { config: { logLevel: "debug" } });
  t.chat("Viewer", "!echo say hi there");
  t.tip("Viewer", 25, { id: "tip-9" });
  const received = lines.filter((l) => l.event === "event.received");
  expect(received.length).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(received)).not.toContain("hi there");
  expect(JSON.stringify(received)).not.toContain("Viewer");
  expect(lines.some((l) => l.event === "chat.command_handled" && l.command === "say")).toBe(true);
  expect(lines.some((l) => l.event === "tip.handled" && l.event_id === "tip-9" && l.amount === 25)).toBe(true);
  expect(lines.some((l) => l.event === "handler.handled" && l.where === "command:say")).toBe(true);
});

test("at info, the routine successes are left out", () => {
  const { lines, sink } = capture();
  const t = testBot((o) => makeBot({ ...o, logSink: sink }), { config: { logLevel: "info" } });
  t.chat("Viewer", "!echo say hi");
  t.tip("Viewer", 25, { id: "tip-10" });
  expect(lines.filter((l) => l.level === "debug")).toEqual([]);
});
