// A real bot (real sockets, real HTTP, a real SQLite file) against a fake Joystick, through a whole life: installs,
// tips, commands, whispers, an expired token, a dropped connection, a replayed event, both kinds of uninstall, shutdown.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, defineCommands, wordCommands, type Bot } from "../../src";
import { fakeJoystick } from "./fake-joystick";

const joystick = fakeJoystick();
const DB = join(tmpdir(), `sdk-e2e-${crypto.randomUUID()}.sqlite`);
const seen = { tips: [] as string[], uninstalled: [] as string[], errors: [] as string[] };
const logs: any[] = [];
let bot: Bot;
let me: string;

const until = async (what: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (what()) return true;
    await Bun.sleep(20);
  }
  return what();
};
const rows = (sql: string) => {
  const db = new Database(DB, { readonly: true });
  try {
    return db.query(sql).all() as any[];
  } finally {
    db.close();
  }
};
const tip = (channel: string, id: string, amount: number) => joystick.emit({ type: "tipped", id, channel_id: channel, text: "", data: { who: "kat", how_much: amount, tip_menu_item: null, is_test: false } });
const chat = (channel: string, user: string, text: string, id: string, badges: object = {}) =>
  joystick.emit({ type: "new_message", id, channel_id: channel, text, data: { author: { username: user, badges }, streamer: { username: "streamerb" }, text, visibility: "public" } });

beforeAll(() => {
  joystick.takeOverSockets();
  const port = joystick.freePort();
  me = `http://127.0.0.1:${port}`;
  bot = createBot(
    {
      info: { name: "Ping", slug: "ping", emoji: "🏓", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write", "chat:whisper:write", "stream:read"],
      commands: wordCommands("ping", { "": { what: "Pong", reply: "chat" }, control: { what: "Control link", who: "streamer", reply: "whisper" } }, { bareId: "status" }),
      handlers: { status: (ctx) => ctx.reply("pong"), control: (ctx) => ctx.sendControlLink() },
      control: { web: true },
      onTip: (ctx, t) => {
        seen.tips.push(`${t.channelId}:${t.username}:${t.amount}`);
        ctx.say(`thanks for ${t.amount}`);
      },
      onUninstall: (channel) => void seen.uninstalled.push(channel),
      onError: (e, c) => void seen.errors.push(`${c.where}: ${e}`),
    },
    {
      config: { port, dbPath: DB, publicUrl: me, clientId: "id", clientSecret: "secret", sendIntervalMs: 50 },
      fetch: joystick.fetch,
      logSink: (_level, line) => void logs.push(JSON.parse(line)),
    },
  );
  bot.start();
});
afterAll(() => {
  joystick.stop();
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) rmSync(f, { force: true });
});

test("two streamers install the bot through the callback, and the bot holds one connection for both", async () => {
  for (const channel of ["chA", "chB"]) {
    const res = await fetch(`${me}/callback?code=${joystick.approve(channel)}&state=x`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith(`/installed#c=${channel}&k=`);
  }
  expect(await until(() => joystick.subscribed("chA") + joystick.subscribed("chB") === 1)).toBe(true);
  expect([...joystick.sockets].length).toBe(1);
  expect((await (await fetch(`${me}/health`)).json()).channels).toBe(2);
});

test("a tip is handled once, and answered in its own channel", async () => {
  tip("chA", "tip-1", 50);
  expect(await until(() => joystick.actions.some((a) => a.data.text === "thanks for 50"))).toBe(true);
  expect(seen.tips).toEqual(["chA:kat:50"]);
  const thanks = joystick.actions.filter((a) => a.data.text === "thanks for 50");
  expect(thanks).toHaveLength(1);
  expect(thanks[0]).toMatchObject({ channel: "chA", viaToken: joystick.installs.get("chA")!.access, data: { action: "send_message" } });
  expect(rows("select count(*) as n from pending_events")[0].n).toBe(0);
});

test("a command is answered in its channel; the control link goes out as a REST whisper, never in chat", async () => {
  chat("chB", "viewer", "!ping", "m-1");
  expect(await until(() => joystick.actions.some((a) => a.channel === "chB" && a.data.text === "pong"))).toBe(true);

  chat("chB", "streamerb", "!ping control", "m-2", { streamer: true });
  expect(await until(() => joystick.rest.some((r) => r.path === "/api/v1/chat/whispers"))).toBe(true);
  const whisper = joystick.rest.find((r) => r.path === "/api/v1/chat/whispers")!;
  expect(whisper.auth).toBe(`Bearer ${joystick.installs.get("chB")!.access}`);
  expect(JSON.parse(whisper.body).username).toBe("streamerb");
  expect(joystick.actions.some((a) => a.data.action === "send_message" && String(a.data.text).includes("/control"))).toBe(false); // never in chat
});

test("when Joystick expires a token and closes the socket, the bot refreshes once, stores the new tokens and reconnects", async () => {
  const a = joystick.installs.get("chA")!;
  const [oldAccess, oldRefresh] = [a.access, a.refresh];
  for (const ws of joystick.socketsOf("chA")) ws.close(4401, "unauthorized");
  a.access = "expired";
  expect(await until(() => joystick.installs.get("chA")!.access !== "expired" && joystick.subscribed("chA") === 1)).toBe(true);
  expect(joystick.installs.get("chA")!.access).not.toBe(oldAccess);
  expect(joystick.tokenCalls.filter((c) => c === `refresh_token:${oldRefresh}`)).toHaveLength(1);
  expect(joystick.installs.get("chA")!.active).toBe(true);
  const row = rows("select access_token, refresh_token from installs where channel_id = 'chA'")[0];
  expect(row).toEqual({ access_token: joystick.installs.get("chA")!.access, refresh_token: joystick.installs.get("chA")!.refresh });
});

test("a connection that drops is re-established with exactly one socket, and a replayed event isn't counted again", async () => {
  for (const ws of joystick.socketsOf("chA")) ws.terminate();
  expect(await until(() => joystick.subscribed("chA") === 1)).toBe(true);
  expect(joystick.socketsOf("chA")).toHaveLength(1);
  tip("chA", "tip-2", 5);
  expect(await until(() => seen.tips.length === 2)).toBe(true);
  tip("chA", "tip-2", 5);
  await Bun.sleep(150);
  expect(seen.tips).toHaveLength(2);
});

test("when a streamer removes the bot, its tokens go at once and the other channel is untouched", async () => {
  joystick.emit({ type: "uninstalled", id: "u-1", channel_id: "chB", text: "", data: { username: "streamerb" } });
  expect(await until(() => seen.uninstalled.includes("chB") && joystick.subscribed("chB") === 0)).toBe(true);
  expect(rows("select channel_id from installs").map((r) => r.channel_id)).toEqual(["chA"]);
  expect(joystick.subscribed("chA")).toBe(1);
});

test("a removal whose event was missed is caught by the status check plus token introspection", async () => {
  joystick.installs.get("chA")!.active = false;
  await bot.checkLive("chA");
  expect(seen.uninstalled).toContain("chA");
  expect(rows("select count(*) as n from installs")[0].n).toBe(0);
});

test("nothing private reached the logs, nothing failed, and shutdown closes every socket", async () => {
  const all = JSON.stringify(logs);
  for (const secret of ["refresh-ch", "h.eyJ", "kat", "viewer", "streamerb", "thanks for", "pong"]) expect(all).not.toContain(secret);
  expect(seen.errors).toEqual([]);
  expect(logs.filter((l) => l.level === "error").map((l) => l.event)).toEqual([]);
  const exits: number[] = [];
  await bot.shutdown("SIGTERM", { exit: (code) => void exits.push(code) });
  expect(exits).toEqual([0]);
  expect(await until(() => joystick.sockets.size === 0)).toBe(true);
});
