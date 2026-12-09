// Telling whose channel a log line or bug report is about: each channel's streamer username (from chat) is saved, and
// the control page shows a support code (the start of the channel id every log line carries).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createBot, defineCommands, type BotOptions } from "../src";
import { testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;

const makeBot = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Who", slug: "who", command: "who", emoji: "🔎", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write"],
      migrationsFolder: MIGRATIONS,
      commands: defineCommands({ status: { what: "Pong", reply: "chat" } }, { overlay: false }),
      handlers: { status: (ctx) => ctx.reply("pong") },
    },
    opts,
  );

let logged: string[] = [];
const originals = { log: console.log, warn: console.warn, error: console.error };
beforeEach(() => {
  logged = [];
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
});
afterEach(() => Object.assign(console, originals));

test("the streamer's username is saved from chat, and follows a rename", () => {
  const t = testBot(makeBot);
  t.install();
  expect(t.bot.rt.store.channels.find(t.CHANNEL)?.streamerName ?? null).toBeNull();
  t.chat("viewer1", "hello", { streamer: "SomeStreamer" });
  expect(t.bot.rt.store.channels.find(t.CHANNEL)!.streamerName).toBe("SomeStreamer");
  t.chat("viewer2", "!who", { streamer: "SomeStreamer" });
  t.chat("viewer2", "hi", { streamer: "Reorganized" });
  expect(t.bot.rt.store.channels.find(t.CHANNEL)!.streamerName).toBe("Reorganized");
});

test("a streamer name that isn't username-shaped isn't saved", () => {
  const t = testBot(makeBot);
  t.install();
  t.chat("viewer1", "hello", { streamer: "<b>not a name</b>" });
  expect(t.bot.rt.store.channels.find(t.CHANNEL)?.streamerName ?? null).toBeNull();
});

test("the streamer's name never reaches the logs", () => {
  const t = testBot(makeBot);
  t.install();
  t.chat("viewer1", "!who", { streamer: "SecretStreamerName" });
  t.chat("SecretStreamerName", "!who control", { streamer: "SecretStreamerName", badges: ["streamer"] });
  expect(logged.join("\n")).not.toContain("SecretStreamerName");
});

test("the control page shows a support code: the start of the channel id", async () => {
  const t = testBot(makeBot);
  t.install();
  t.chat("viewer1", "hello");
  const { data } = await t.api.api.control({ secret: t.secret() }).get();
  expect(data!.supportCode).toBe(t.CHANNEL.slice(0, 8).toLowerCase());
});
