// Telling whose channel a log line or bug report is about: each channel's streamer username (from chat) is saved, and
// the control page shows a support code (the start of the channel id every log line carries).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createBot, defineCommands, wordCommands, type BotOptions } from "../../src";
import { testBot } from "../../src/testing/test-bot";


const makeBot = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Who", slug: "who", emoji: "🔎", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write"],
      commands: wordCommands("who", { "": { what: "Pong", reply: "chat" }, control: { what: "Control link", who: "streamer", reply: "whisper" } }, { bareId: "status" }),
      handlers: { status: (ctx) => ctx.reply("pong"), control: (ctx) => ctx.sendControlLink() },
      control: { web: true, chat: { trigger: "!who" } },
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
  t.chat("SecretStreamerName", "!who block SecretStreamerName", { streamer: "SecretStreamerName", badges: ["streamer"] });
  expect(logged.join("\n")).not.toContain("SecretStreamerName");
});

test("the control page shows a support code: the start of the channel id", async () => {
  const t = testBot(makeBot);
  t.install();
  t.chat("viewer1", "hello");
  const r = await t.control().view();
  expect(r.ok && r.data!.supportCode).toBe(t.CHANNEL.slice(0, 8).toLowerCase());
});
