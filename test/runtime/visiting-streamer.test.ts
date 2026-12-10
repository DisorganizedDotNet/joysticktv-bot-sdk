// Joystick's `streamer` badge does not mean "owns this channel": a streamer chatting in someone else's channel carries
// it there too. Only the streamer Joystick names on the message is the owner; everyone else is a viewer (or a mod, by
// their mod badge), whatever badges they carry.
import { expect, test } from "bun:test";
import { createBot, parseChat, parseChatEdit, wordCommands, type BotOptions } from "../../src";
import { testBot } from "../../src/testing/test-bot";

const make = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Visit", slug: "visit", emoji: "🚪", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write", "chat:whisper:write"],
      commands: wordCommands(
        "visit",
        {
          "": { what: "Anyone", reply: "chat" },
          modonly: { what: "Mods", who: "mods", reply: "chat" },
          boss: { what: "Streamer", who: "streamer", reply: "chat" },
          control: { what: "Control link", who: "mods", reply: "whisper", whilePaused: true },
          overlay: { what: "Overlay link", who: "mods", reply: "whisper", whilePaused: true },
        },
        { bareId: "status" },
      ),
      handlers: {
        status: (ctx) => ctx.reply(`roles ${JSON.stringify(ctx.user.roles)}`),
        modonly: (ctx) => ctx.reply("mod ok"),
        boss: (ctx) => ctx.reply("boss ok"),
        control: (ctx) => ctx.sendControlLink(),
        overlay: (ctx) => ctx.sendOverlayLink(),
      },
      overlayUrl: (ch) => `https://bot.test/overlay?channel=${ch}`,
      overlaySize: { width: 1, height: 1 },
      control: { web: true, chat: { trigger: "!visit" } },
    },
    { ...opts, logSink: () => {} },
  );

/** A streamer from another channel: Joystick's streamer badge, while the message names "Host" as this channel's owner. */
const VISITOR = { badges: ["streamer"], streamer: "Host" };

test("the streamer badge on someone who isn't the named owner gives no roles", () => {
  const ev = (username: string, badges: Record<string, boolean>) => ({ v: 2, type: "new_message", id: "m", channel_id: "c", data: { author: { username, badges }, streamer: { username: "Host" }, text: "hi", visibility: "public" } });
  expect(parseChat(ev("Visitor", { streamer: true }))?.roles).toEqual({ streamer: false, mod: false, subscriber: false, bot: false });
  expect(parseChat(ev("Visitor", { streamer: true }))?.streamer).toBe("Host");
  expect(parseChat(ev("host", {}))?.roles).toMatchObject({ streamer: true, mod: true }); // the owner, by name, any case
  expect(parseChat(ev("Visitor", { streamer: true, mod: true }))?.roles).toMatchObject({ streamer: false, mod: true }); // a visiting streamer who really is a mod here
  expect(parseChatEdit({ ...ev("Visitor", { streamer: true }), type: "edit_message" })?.roles.streamer).toBe(false);
});

test("a visiting streamer runs no streamer or mod command, gets no link, and controls nothing", async () => {
  const t = testBot(make);
  t.allowWhispers();
  t.chat("Visitor", "!visit", VISITOR);
  expect(t.take()).toEqual(['roles {"streamer":false,"mod":false,"subscriber":false,"bot":false}']);
  for (const cmd of ["!visit modonly", "!visit boss", "!visit control", "!visit overlay", "!visit pause", "!visit block Kat", "!visit set channelCommandsPerMinute 1"]) t.chat("Visitor", cmd, VISITOR);
  await t.flush();
  await t.flush();
  expect(t.sent).toEqual([]);
  expect(t.bot.rt.store.channels.get(t.CHANNEL).paused).toBe(false);
  expect(t.bot.rt.store.blocks.has(t.CHANNEL, "Kat")).toBe(false);
  expect((t.bot.rt.settingsFor(t.CHANNEL) as Record<string, unknown>).channelCommandsPerMinute).toBe(20);
  // The channel's owner is still who the message names, never the visitor.
  expect(t.bot.rt.isStreamer(t.CHANNEL, "Visitor")).toBe(false);
  expect(t.bot.rt.isStreamer(t.CHANNEL, "Host")).toBe(true);
});

test("the real owner needs no badge, and still gets everything", async () => {
  const t = testBot(make);
  t.allowWhispers();
  t.chat("Host", "!visit boss");
  t.chat("Host", "!visit pause");
  t.chat("Host", "!visit control");
  await t.flush();
  await t.flush();
  expect(t.sent.map((m) => [m.kind, m.to ?? null, m.text.replace(/k=.*/, "k=…")])).toEqual([
    ["command", null, "boss ok"],
    ["command", null, "🚪 Paused."],
    ["whisper", "Host", "🔒 Visit control page: https://bot.test/control#k=…"],
  ]);
});

test("with no streamer named on a message, nobody is the owner, badge or not", () => {
  const t = testBot(make);
  t.bot.handleEvent({ v: 2, type: "new_message", id: "n1", channel_id: t.CHANNEL, data: { author: { username: "Someone", badges: { streamer: true } }, text: "!visit boss", visibility: "public" } });
  expect(t.take()).toEqual([]);
  expect(t.bot.rt.store.channels.find(t.CHANNEL)?.streamerName ?? null).toBeNull();
});
