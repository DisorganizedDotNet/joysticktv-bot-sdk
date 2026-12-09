// What the SDK does with the events and actions Joystick really has: uninstalls, edited messages, messages that aren't
// public, repeated deliveries, refused actions, moderation, and the REST endpoints.
import { afterEach, expect, test } from "bun:test";
import { createBot, defineCommands, eventData, joystickClient, parseChatEdit, parseStreamEvent, type BotOptions, type ChatEdit, type JoystickApi } from "../src";
import { loadConfig } from "../src/runtime/config";
import { createOAuth, Gateway, type OAuth } from "../src/joystick/client";
import { createLogger, type LogLevel } from "../src/telemetry/log";
import type { Install, Store } from "../src/storage/store";
import { testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;

type Seen = { uninstalled: string[]; edits: ChatEdit[]; chats: string[]; pings: number };
function make(seen: Seen) {
  return (opts: BotOptions) =>
    createBot(
      {
        info: { name: "Echo", slug: "echo", command: "echo", emoji: "🔊", operatorName: "Test", contactEmail: "" },
        scopes: ["chat:read", "chat:write"],
        migrationsFolder: MIGRATIONS,
        commands: defineCommands({ status: { what: "Pong", reply: "chat" } }, { overlay: false }),
        handlers: { status: (ctx) => (seen.pings++, ctx.reply("pong")) },
        onChat: (_ctx, chat) => void seen.chats.push(`${chat.visibility}:${chat.text}`),
        onChatEdit: (_ctx, edit) => void seen.edits.push(edit),
        onUninstall: (channelId) => void seen.uninstalled.push(channelId),
      },
      opts,
    );
}
const fresh = (): Seen => ({ uninstalled: [], edits: [], chats: [], pings: 0 });

// ---------- uninstalls ----------

test("Joystick's uninstalled event removes the install at once: tokens deleted, control link dead, bot told", () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.install();
  const secret = t.secret();
  expect(t.bot.rt.isInstalled(t.CHANNEL)).toBe(true);

  t.uninstalled();

  expect(t.bot.rt.isInstalled(t.CHANNEL)).toBe(false);
  expect(t.bot.rt.store.installs.all()).toEqual([]);
  expect(t.bot.rt.store.channels.bySecret(secret)).toBeUndefined();
  expect(seen.uninstalled).toEqual([t.CHANNEL]);
});

test("an uninstalled event for one channel leaves the others alone, and a repeat does nothing", () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.install("ch1");
  t.install("ch2");
  t.uninstalled({ channel: "ch2" });
  t.uninstalled({ channel: "ch2" });
  expect(t.bot.rt.isInstalled("ch1")).toBe(true);
  expect(seen.uninstalled).toEqual(["ch2"]);
});

/** A bot whose Joystick answers "not installed" for the stream check and `active` for token introspection. */
function notInstalled(seen: Seen, introspect: () => Response) {
  const asked: string[] = [];
  const t = testBot((o) =>
    make(seen)({
      ...o,
      fetch: async (url: string) => {
        asked.push(new URL(url).pathname);
        if (url.endsWith("/api/oauth/introspect")) return introspect();
        return json({ errors: { bot: ["This bot has not been installed"] } }, 400);
      },
    }),
  );
  t.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  return { t, asked };
}

test("a missed uninstall is caught: 'not installed' plus dead tokens removes the install", async () => {
  const seen = fresh();
  const { t, asked } = notInstalled(seen, () => json({ active: false }));
  await t.bot.checkLive("ch1");
  expect(asked.filter((p) => p === "/api/oauth/introspect").length).toBe(2); // the access token and the refresh token
  expect(t.bot.rt.isInstalled("ch1")).toBe(false);
  expect(seen.uninstalled).toEqual(["ch1"]);
});

test("'not installed' alone never removes an install: live tokens, or no answer, keep it", async () => {
  const seen = fresh();
  const live = notInstalled(seen, () => json({ active: true }));
  await live.t.bot.checkLive("ch1");
  expect(live.t.bot.rt.isInstalled("ch1")).toBe(true);

  const down = notInstalled(seen, () => new Response("oops", { status: 500 }));
  await down.t.bot.checkLive("ch1");
  expect(down.t.bot.rt.isInstalled("ch1")).toBe(true);

  const odd = notInstalled(seen, () => json({ nothing: "useful" }));
  await odd.t.bot.checkLive("ch1");
  expect(odd.t.bot.rt.isInstalled("ch1")).toBe(true);
  expect(seen.uninstalled).toEqual([]);
});

test("rt.uninstall ends the install at Joystick with its refresh token, then removes it here", async () => {
  const seen = fresh();
  const calls: { path: string; body: string; auth: string | null }[] = [];
  const t = testBot((o) =>
    make(seen)({
      ...o,
      config: { ...o.config, clientId: "id", clientSecret: "secret" },
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({ path: new URL(url).pathname, body: String(init?.body ?? ""), auth: new Headers(init?.headers).get("authorization") });
        return new Response("", { status: 200 });
      },
    }),
  );
  t.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "the-refresh-token", expiresAt: Date.now() + 30 * 86_400_000 });

  expect(await t.bot.rt.uninstall("ch1")).toBe(true);
  expect(calls).toEqual([{ path: "/api/oauth/revoke", body: "token=the-refresh-token", auth: `Basic ${btoa("id:secret")}` }]);
  expect(t.bot.rt.isInstalled("ch1")).toBe(false);
  expect(seen.uninstalled).toEqual(["ch1"]);
  expect(await t.bot.rt.uninstall("ch1")).toBe(false);
});

// ---------- chat: edits, visibility, repeats ----------

test("an edited message reaches onChatEdit with what it said before, and never runs a command", () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.chat("viewer", "hello", { id: "m1" });
  t.edit("viewer", "m1", "!echo", "hello");
  expect(seen.pings).toBe(0);
  expect(t.take()).toEqual([]);
  expect(seen.edits).toHaveLength(1);
  expect(seen.edits[0]).toMatchObject({ eventId: "m1", username: "viewer", text: "!echo", previousText: "hello", editCount: 1 });
});

test("edits from bots and from blocked viewers are dropped", () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.bot.rt.store.blocks.add(t.CHANNEL, "troll");
  t.edit("troll", "m1", "new", "old");
  t.edit("somebot", "m2", "new", "old", { badges: ["bot"] });
  expect(seen.edits).toEqual([]);
});

test("parseChatEdit reads Joystick's edit_message and nothing else", () => {
  expect(parseChatEdit({ type: "new_message", channel_id: "c", data: { author: { username: "a" }, text: "x" } })).toBeNull();
  expect(parseChatEdit({ type: "edit_message", id: "m", channel_id: "c", data: { author: { username: "a", badges: {} }, text: "x" } })).toMatchObject({
    eventId: "m",
    text: "x",
    visibility: "public",
  });
});

test("a command in a message that isn't public is never answered in public chat", async () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.chat("viewer", "!echo");
  expect(t.take()).toEqual(["pong"]); // ordinary chat: answered in chat, as the verb declares

  t.advance(120);
  t.bot.resetCooldowns();
  t.chat("viewer", "!echo", { visibility: "subscribers" });
  await t.flush();
  expect(seen.pings).toBe(2); // the command still ran
  expect(t.sent.filter((m) => m.kind !== "whisper")).toEqual([]); // but nothing went to public chat
  expect(seen.chats).toEqual(["public:!echo", "subscribers:!echo"]);
});

test("with the whisper permission, the answer to a message that isn't public is whispered", async () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.allowWhispers();
  t.chat("viewer", "!echo", { visibility: "private" });
  await t.flush();
  expect(t.sent).toEqual([{ channelId: "(rest)", kind: "whisper", text: "pong", to: "viewer" }]);
});

test("a chat message delivered twice runs its command once", () => {
  const seen = fresh();
  const t = testBot(make(seen));
  t.chat("viewer", "!echo", { id: "same" });
  t.chat("viewer", "!echo", { id: "same" });
  expect(seen.pings).toBe(1);
  expect(seen.chats).toEqual(["public:!echo"]);
});

// ---------- other stream events ----------

test("events Joystick doesn't document arrive with their data; eventData types the known ones", () => {
  const goal = parseStreamEvent({ v: 2, type: "tip_goal_increased", id: "g", channel_id: "c", data: { amount: 50, by_user: "kat", current: 150, previous: 100 } })!;
  expect(goal).toMatchObject({ type: "tip_goal_increased", username: "kat", channelId: "c" });
  expect(eventData(goal, "tip_goal_increased")?.current).toBe(150);
  expect(eventData(goal, "followed")).toBeNull();

  const raid = parseStreamEvent({ v: 2, type: "dropin_stream", id: "d", channel_id: "c", data: { origin: "other", number_of_viewers: 12, destination_username: "host" } })!;
  expect(eventData(raid, "dropin_stream")?.number_of_viewers).toBe(12);

  // Chat edits and uninstalls have their own handling: they aren't also delivered as generic stream events.
  expect(parseStreamEvent({ v: 2, type: "edit_message", id: "e", channel_id: "c", data: {} })).toBeNull();
  expect(parseStreamEvent({ v: 2, type: "uninstalled", id: "u", channel_id: "c", data: {} })).toBeNull();
});

// ---------- the gateway: refused actions, and sending actions ----------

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

async function gateway() {
  globalThis.WebSocket = FakeSocket as any;
  const lines: { level: LogLevel; line: string }[] = [];
  const events: unknown[] = [];
  let errors = 0;
  const install = { id: 1, channelId: "ch1", accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 } as Install;
  const gw = new Gateway({
    install,
    oauth: {} as OAuth,
    store: {} as Store,
    config: { ...loadConfig({ dbPath: ":memory:" }), sendIntervalMs: 10 },
    tag: "test-bot",
    log: createLogger("test-bot", {}, (level, line) => lines.push({ level, line })),
    onEvent: (ev) => events.push(ev),
    onRevoked: () => {},
    onError: () => errors++,
  });
  gw.start();
  await Bun.sleep(0);
  const ws = FakeSocket.last!;
  ws.emit({ type: "welcome" });
  ws.emit({ type: "confirm_subscription" });
  const logged = (event: string) => lines.map((l) => JSON.parse(l.line)).filter((l) => l.event === event);
  return { gw, ws, events, logged, errors: () => errors };
}

test("an action Joystick refuses is logged and counted, whether the error frame is bare or wrapped, and is never treated as an event", async () => {
  const { gw, ws, events, logged, errors } = await gateway();
  ws.emit({ error: "missing permission chat:moderate" });
  ws.emit({ identifier: "{}", message: { error: "user not found" } });
  ws.emit({ identifier: "{}", message: { v: 2, type: "followed", id: "f", channel_id: "ch1", data: { who: "kat" } } });
  gw.stop();
  expect(logged("gateway.error").map((l) => l.detail)).toEqual(["missing permission chat:moderate", "user not found"]);
  expect(errors()).toBe(2);
  expect(events).toHaveLength(1);
});

test("gateway.action sends any action in Joystick's envelope, and says when the socket isn't ready", async () => {
  const { gw, ws } = await gateway();
  ws.sent.length = 0;
  expect(gw.action({ action: "unmute_user", username: "kat", channel_id: "ch1" })).toBe(true);
  const frame = JSON.parse(ws.sent[0]!);
  expect(frame.command).toBe("message");
  expect(JSON.parse(frame.identifier)).toEqual({ channel: "GatewayChannel", event_version: "v2" });
  expect(JSON.parse(frame.data)).toEqual({ action: "unmute_user", username: "kat", channel_id: "ch1" });
  ws.readyState = 3;
  expect(gw.action({ action: "unmute_user", username: "kat", channel_id: "ch1" })).toBe(false);
  gw.stop();
});

// ---------- REST: one method per documented endpoint ----------

test("the REST client calls Joystick's documented paths, with ids and names escaped", async () => {
  const calls: string[] = [];
  const api = (async (channelId: string, method: string, path: string, body?: unknown) => {
    calls.push(`${channelId} ${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`);
    return null;
  }) as JoystickApi;
  const actions: unknown[] = [];
  const j = joystickClient(api, "ch1", (data) => (actions.push(data), true));

  await j.me();
  await j.identity();
  await j.stream.get();
  await j.stream.update({ stream_title: "New title", tags: ["irl"] });
  await j.chat.send("hello");
  await j.chat.whisper("kat", "psst");
  await j.chat.deleteMessage("m/1");
  await j.emotes({ page: 2, perPage: 50 });
  await j.moderation.ban("m1");
  await j.moderation.unban("some user");
  await j.moderation.mute("m1");
  await j.moderation.addModerator("kat");
  await j.moderation.removeModerator("kat");
  await j.followers();
  await j.moderators({ page: 3 });
  await j.subscribers({ perPage: 100 });
  await j.bannedWords.list();
  await j.bannedWords.add("word");
  await j.bannedWords.remove("word");
  await j.tipMenus.list();
  await j.tipMenus.get(7);
  await j.tipMenus.create({ title: "Requests", items: [{ title: "Song", amount: 500 }] });
  await j.tipMenus.update(7, { active: false });
  await j.tipMenus.remove(7);
  await j.tipMenus.addItem(7, { title: "Shoutout", amount: 100 });
  await j.tipMenus.updateItem(7, 9, { amount: 150 });
  await j.tipMenus.removeItem(7, 9);
  await j.tipGoals.list({ page: 1 });
  await j.tipGoals.get(3);
  await j.tipGoals.create({ title: "Party", amount: 10000 });
  await j.tipGoals.update(3, { active: true });
  await j.tipGoals.remove(3);
  await j.tipGoals.reset(3);
  await j.tipGoals.addMilestone(3, { title: "Break", amount: 500 });
  await j.tipGoals.updateMilestone(3, 4, { amount: 600 });
  await j.tipGoals.removeMilestone(3, 4);

  expect(calls).toEqual([
    "ch1 GET /me",
    "ch1 GET /me/identity",
    "ch1 GET /me/stream",
    'ch1 PUT /me/stream {"stream_title":"New title","tags":["irl"]}',
    'ch1 POST /chat/messages {"text":"hello"}',
    'ch1 POST /chat/whispers {"username":"kat","text":"psst"}',
    "ch1 DELETE /chat/messages/m%2F1",
    "ch1 GET /emotes?page=2&per_page=50",
    "ch1 POST /chat/messages/m1/ban",
    "ch1 DELETE /chat/users/some%20user/ban",
    "ch1 POST /chat/messages/m1/mute",
    'ch1 POST /moderators {"username":"kat"}',
    "ch1 DELETE /moderators/kat",
    "ch1 GET /followers",
    "ch1 GET /moderators?page=3",
    "ch1 GET /subscribers?per_page=100",
    "ch1 GET /banned-words",
    'ch1 POST /banned-words {"word":"word"}',
    'ch1 DELETE /banned-words {"word":"word"}',
    "ch1 GET /tip-menus",
    "ch1 GET /tip-menus/7",
    'ch1 POST /tip-menus {"title":"Requests","items":[{"title":"Song","amount":500}]}',
    'ch1 PUT /tip-menus/7 {"active":false}',
    "ch1 DELETE /tip-menus/7",
    'ch1 POST /tip-menus/7/items {"title":"Shoutout","amount":100}',
    'ch1 PUT /tip-menus/7/items/9 {"amount":150}',
    "ch1 DELETE /tip-menus/7/items/9",
    "ch1 GET /tip-goals?page=1",
    "ch1 GET /tip-goals/3",
    'ch1 POST /tip-goals {"title":"Party","amount":10000}',
    'ch1 PUT /tip-goals/3 {"active":true}',
    "ch1 DELETE /tip-goals/3",
    "ch1 POST /tip-goals/3/reset",
    'ch1 POST /tip-goals/3/milestones {"title":"Break","amount":500}',
    'ch1 PUT /tip-goals/3/milestones/4 {"amount":600}',
    "ch1 DELETE /tip-goals/3/milestones/4",
  ]);

  expect(j.moderation.unmute("kat")).toBe(true);
  expect(actions).toEqual([{ action: "unmute_user", username: "kat", channel_id: "ch1" }]);
  expect(joystickClient(api, "ch1").moderation.unmute("kat")).toBe(false); // no live connection to send it on
});

// ---------- OAuth: token inspection ----------

test("introspect asks Joystick about a token with the bot's credentials, and never mistakes a failed answer for 'revoked'", async () => {
  const config = { ...loadConfig({ dbPath: ":memory:" }), clientId: "id", clientSecret: "secret" };
  let answer: () => Response = () => json({ active: true, username: "host", sub: "install-1" });
  const calls: { url: string; body: string; auth: string | null }[] = [];
  const oauth = createOAuth(config, ["chat:read"], async (url, init) => {
    calls.push({ url, body: String(init?.body ?? ""), auth: new Headers(init?.headers).get("authorization") });
    return answer();
  });

  expect(await oauth.introspect("abc")).toMatchObject({ active: true, username: "host" });
  expect(calls[0]).toEqual({ url: "https://api.joystick.tv/api/oauth/introspect", body: "token=abc", auth: `Basic ${btoa("id:secret")}` });

  answer = () => json({ active: false });
  expect((await oauth.introspect("abc")).active).toBe(false);
  answer = () => new Response("down", { status: 503 });
  expect(oauth.introspect("abc")).rejects.toThrow();
  answer = () => json({});
  expect(oauth.introspect("abc")).rejects.toThrow();
});
