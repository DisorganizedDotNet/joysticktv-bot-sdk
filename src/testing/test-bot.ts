import { treaty, type Treaty } from "@elysiajs/eden";
import type { BotConfig } from "../runtime/config";
import type { Bot, BotOptions } from "../create-bot";
import type { MessageKind } from "../runtime/outbox";
import { defineCommands } from "../runtime/commands";
import { createControlClient } from "../web/control-client";

/** For test bots that don't care about commands: just a bare `!<word>` that does nothing. */
export const minimalCommands = {
  commands: defineCommands({ status: { trigger: "!status", what: "Status", reply: "whisper" } }),
  handlers: { status: () => {} },
};

export type SentMessage = { channelId: string; kind: MessageKind; text: string; to?: string };

/**
 * Builds a bot with an in-memory database, a fake clock and captured chat output, and gives helpers to feed it
 * Joystick events. `make` is the bot's factory, e.g. `(opts) => makeMyBot(opts)`.
 */
/**
 * One REST call the bot made to Joystick, as `testBot`'s `rest` sees it: the channel whose token it carried, and the
 * path under /api/v1 (e.g. "/tip-menus").
 */
export type RestCall = { channelId: string | null; method: string; path: string; body: unknown };

export function testBot<B extends Bot>(
  make: (opts: BotOptions) => B,
  opts: {
    config?: Partial<BotConfig>;
    /**
     * Answers the bot's calls to Joystick's REST API (whispers are already faked). Return the JSON body Joystick would
     * send, a `Response` for another status, or undefined for a 404.
     */
    rest?: (call: RestCall) => unknown | Promise<unknown>;
  } = {},
) {
  let now = 1_800_000_000_000;
  const clock = { now: () => now };
  const sent: SentMessage[] = [];
  /** Set to an HTTP status to make Joystick's whisper endpoint fail (e.g. 422). */
  const whisperFail = { status: 0 };
  // Joystick's REST API, faked: whispers are recorded like chat output; nothing in a test reaches the network.
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/chat/whispers") && init?.method === "POST") {
      if (whisperFail.status) return new Response(JSON.stringify({ errors: { chat: ["refused"] } }), { status: whisperFail.status });
      const body = JSON.parse(String(init.body)) as { username: string; text: string };
      sent.push({ channelId: "(rest)", kind: "whisper", text: body.text, to: body.username });
      return new Response(JSON.stringify({ sent: true, username: body.username }), { status: 201 });
    }
    if (opts.rest && u.pathname.startsWith("/api/v1/")) {
      // The channel is the one named in the install's token (as `install()` makes it).
      const token = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? (init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
      let channelId: string | null = null;
      try {
        channelId = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).channel_id ?? null;
      } catch {}
      const raw = typeof init?.body === "string" ? init.body : null;
      const answer = await opts.rest({ channelId, method: init?.method ?? "GET", path: u.pathname.slice("/api/v1".length) + u.search, body: raw ? JSON.parse(raw) : undefined });
      if (answer instanceof Response) return answer;
      if (answer !== undefined) return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not faked in tests", { status: 404 });
  }) as unknown as NonNullable<BotOptions["fetch"]>;
  const bot = make({
    clock,
    fetch: fakeFetch,
    sender: (channelId, m) => {
      // Joystick silently drops public bot messages that link to a domain it hasn't allowed, so a bot
      // must never post one: links go out with rt.whisper. Any test that makes a bot do it fails here.
      if (m.kind !== "whisper" && /https?:\/\/|\b[\w-]+\.[\w-]+\.(?:net|com|tv)\b/i.test(m.text))
        throw new Error(`public bot message with a link (Joystick drops these): ${m.text.replace(/k=[^\s&]+/, "k=…")}`);
      sent.push({ channelId, ...m });
    },
    config: { dbPath: ":memory:", publicUrl: "https://bot.test", ...opts.config },
  });
  const CHANNEL = "ch1";

  return {
    bot,
    sent,
    whisperFail,
    clock,
    CHANNEL,
    /**
     * What Joystick says about the channel being live, as its stream status would (null: unknown, the default). Stream
     * start and end events set it too. The chat room stays open while a channel is offline.
     */
    live(value: boolean | null, channel = CHANNEL) {
      // As the minute's status check answers: a stream it says started or ended reaches onStreamStart, onStreamEnd and
      // onLiveStatus, the way the running bot catches up a start or end it didn't hear.
      if (value === null) bot.setLive(channel, null);
      else bot.applyLiveStatus(channel, value);
    },
    /** Moves the fake clock forward (the bot records it is alive, as it does every second while running). */
    advance(seconds: number) {
      now += seconds * 1000;
      bot.rt.store.meta.set("last_alive_at", now);
    },
    /**
     * A tip in the shape Joystick sends: `who`, `how_much`, `tip_menu_item`, `is_test`. `test` makes it a streamer's
     * test tip. `message` is a tip-menu item's title. A typed tip (`!tip 50 dare1`) is two events, as on Joystick:
     * `t.chat(user, "!tip 50 dare1")` and `t.tip(user, 50)` with no message (see `typedTipMessages`).
     */
    tip(username: string, amount: number, o: { channel?: string; id?: string; message?: string; test?: boolean } = {}) {
      bot.handleEvent({
        v: 2,
        type: "tipped",
        id: o.id ?? crypto.randomUUID(),
        channel_id: o.channel ?? CHANNEL,
        text: `${username} tipped ${amount} tokens`,
        data: { who: username, how_much: amount, tip_menu_item: o.message ?? null, is_test: o.test ?? false },
      });
    },
    /** A chat message. `id` is the message's id (random by default); `visibility` is "public" unless given. */
    chat(username: string, text: string, o: { channel?: string; badges?: string[]; streamer?: string; id?: string; visibility?: string } = {}) {
      bot.handleEvent({
        v: 2,
        type: "new_message",
        id: o.id ?? crypto.randomUUID(),
        channel_id: o.channel ?? CHANNEL,
        // Badges as Joystick's v2 events send them: an object of flags.
        data: {
          author: { username, badges: Object.fromEntries(["bot", "new", "streamer", "staff", "mod", "subscriber", "host", ...(o.badges ?? [])].map((b) => [b, (o.badges ?? []).includes(b)])) },
          streamer: { username: o.streamer ?? "Host" },
          text,
          visibility: o.visibility ?? "public",
        },
      });
    },
    /** A viewer edits the message `id` to say `text` (it said `previous` before). */
    edit(username: string, id: string, text: string, previous: string, o: { channel?: string; badges?: string[] } = {}) {
      bot.handleEvent({
        v: 2,
        type: "edit_message",
        id,
        channel_id: o.channel ?? CHANNEL,
        data: {
          author: { username, badges: Object.fromEntries((o.badges ?? []).map((b) => [b, true])) },
          streamer: { username: "Host" },
          text,
          visibility: "public",
          edited: true,
          edit_count: 1,
          previous_text: previous,
        },
      });
    },
    /** The streamer removes the bot: Joystick's `uninstalled` event. */
    uninstalled(o: { channel?: string } = {}) {
      bot.handleEvent({ v: 2, type: "uninstalled", id: crypto.randomUUID(), channel_id: o.channel ?? CHANNEL, data: { username: "Host" } });
    },
    presence(username: string, joined = true, o: { channel?: string } = {}) {
      bot.handleEvent({ v: 2, type: joined ? "enter_stream" : "leave_stream", id: crypto.randomUUID(), channel_id: o.channel ?? CHANNEL, data: { username } });
    },
    /** A stream event such as "followed", "started", "stream_ending" or "ended" (Joystick's names). */
    streamEvent(type: string, data: Record<string, unknown> = {}, o: { channel?: string; id?: string; text?: string } = {}) {
      bot.handleEvent({ v: 2, type, id: o.id ?? crypto.randomUUID(), channel_id: o.channel ?? CHANNEL, text: o.text, data });
    },
    /**
     * Joystick's stream-status check answers `live` (what a running bot asks every minute). After `bot.setLive(ch, null)`
     * this is the first answer after a restart. Bots hear it through onLiveStatus only when it changes what was known.
     */
    joystickSays(live: boolean, o: { channel?: string } = {}) {
      bot.applyLiveStatus(o.channel ?? CHANNEL, live);
    },
    /** Texts sent since the last take(), then clears them. */
    take(): string[] {
      return sent.splice(0).map((m) => m.text);
    },
    secret: (channelId = CHANNEL) => bot.rt.store.channels.get(channelId).controlSecret,
    /** Records an install for the channel (as after the OAuth callback), without starting a gateway. */
    install(channelId = CHANNEL) {
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const token = `${b64({ alg: "none" })}.${b64({ channel_id: channelId })}.x`;
      bot.rt.store.installs.save({ accessToken: token, refreshToken: "test", expiresAt: now + 30 * 86_400_000 });
    },
    /**
     * Installs the channel with the "Send whispers" permission, so whispered replies really go out as whispers
     * (they arrive after a tick: `await t.flush()`). Without it, whispered replies fall back to chat right away.
     */
    allowWhispers(channelId = CHANNEL) {
      this.install(channelId);
      bot.rt.store.channels.setScope(channelId, "chat:read chat:write chat:whisper:write");
    },
    /** Lets pending whispers (Joystick API calls) finish. */
    flush: () => Bun.sleep(5),
    /**
     * The channel's web control, as a page or a Discord bot would call it (through the bot's own server). Pass the
     * bot's `control.web` path and header if it changed them.
     */
    control(channelId = CHANNEL, web: { path?: string; header?: string } = {}) {
      const secret = bot.rt.store.channels.get(channelId).controlSecret;
      return createControlClient({ secret, ...web, baseUrl: "http://bot.test", fetch: ((input: string | URL | Request, init?: RequestInit) => bot.app.handle(new Request(input, init))) as typeof fetch });
    },
    /** A typed client for the bot's own HTTP API (its routes and anything it adds). */
    api: treaty(bot.app) as Treaty.Create<B["app"]>,
  };
}
