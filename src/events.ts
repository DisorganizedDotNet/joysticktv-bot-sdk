// Joystick gateway events → the two shapes bots care about. Handles the v2 envelope and falls back to legacy v1.

export type Roles = { streamer: boolean; mod: boolean; subscriber: boolean; bot: boolean };
/**
 * `message` is the tipper's text: what they typed after `!tip <amount>`, or the tip menu item they picked.
 * A real tip-menu purchase (2026-12-08) carried the item's title in `data.tip_menu_item`, next to `who`, `how_much` and
 * `is_test`. Where a typed message goes is still unconfirmed, so other names are checked too, skipping blank ones.
 */
export type Tip = {
  eventId?: string;
  channelId: string;
  username: string;
  amount: number;
  message?: string;
  /** Set when the tipper is on the channel's block list (only bots with `receiveBlockedTips` ever see these). */
  blocked?: boolean;
  /** Joystick's test tip (`data.is_test`), sent from the streamer's dashboard: no tokens moved. Only `onTestTip` sees these. */
  test?: true;
};
/** `streamer` is the channel owner's username when Joystick sends it (v2 messages do), so bots can name the channel. */
export type Chat = { eventId?: string; channelId: string; username: string; text: string; roles: Roles; streamer?: string };

const parseJson = (s: unknown): any => {
  if (typeof s !== "string") return s && typeof s === "object" ? s : {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};

const TIP_TEXT = /^(\S+)\s+tipped\s+(\d+)\s+tokens?/i;

export function parseTip(ev: any): Tip | null {
  const isV2 = ev?.type === "tipped";
  const isV1 = ev?.event === "StreamEvent" && ev?.type === "Tipped";
  if (!isV2 && !isV1) return null;

  const data: any = isV2 ? (ev.data ?? {}) : parseJson(ev.metadata);
  const fromText = typeof ev.text === "string" ? ev.text.match(TIP_TEXT) : null;

  const username = data.who ?? data.username ?? fromText?.[1];
  const amount = Number(data.how_much ?? data.amount ?? fromText?.[2]);
  const channelId = ev.channel_id ?? ev.channelId;

  if (!username || !channelId || !Number.isFinite(amount) || amount <= 0) return null;
  // The first field with words in it: a plain tip may send `tip_menu_item` blank, with the message elsewhere.
  const raw = [data.tip_menu_item, data.message, data.note, data.comment, data.tip_message].find((v) => typeof v === "string" && v.trim());
  const fromTextMessage = typeof ev.text === "string" ? ev.text.match(/tipped\s+\d+\s+tokens?\s*[:\-–]\s*(.+)$/i)?.[1] : undefined;
  const message = raw?.trim() || fromTextMessage?.trim() || undefined;
  const tip: Tip = { eventId: ev.id ?? undefined, channelId: String(channelId), username: String(username), amount, message };
  return data.is_test === true ? { ...tip, test: true } : tip;
}

// Joystick's v2 chat events send badges as an object of flags ({ "streamer": true, "mod": false, ... }); older
// payloads used a list of names or { name } objects. Both give the list of badges the author has.
const badgeNames = (badges: unknown): string[] =>
  Array.isArray(badges)
    ? badges.map((b) =>
        String(typeof b === "object" && b ? ((b as any).name ?? (b as any).type ?? "") : b).toLowerCase(),
      )
    : badges && typeof badges === "object"
      ? Object.entries(badges as Record<string, unknown>)
          .filter(([, on]) => on === true)
          .map(([name]) => name.toLowerCase())
      : [];

export function parseChat(ev: any): Chat | null {
  if (ev?.type === "new_message" && ev.data) {
    const { author, streamer, text, subscription } = ev.data;
    if (!author?.username || typeof text !== "string" || ev.channel_id == null) return null;
    const badges = badgeNames(author.badges);
    const streamerName = streamer?.username ? String(streamer.username).toLowerCase() : "";
    const isStreamer = badges.includes("streamer") || streamerName === String(author.username).toLowerCase();
    return {
      eventId: ev.id ?? undefined,
      channelId: String(ev.channel_id),
      username: String(author.username),
      text,
      roles: {
        streamer: isStreamer,
        mod: isStreamer || badges.includes("mod") || badges.includes("moderator"),
        subscriber: badges.includes("subscriber") || !!subscription,
        bot: badges.includes("bot") || !!author.isBot,
      },
      ...(streamer?.username ? { streamer: String(streamer.username) } : isStreamer ? { streamer: String(author.username) } : {}),
    };
  }
  if (ev?.event === "ChatMessage" && ev.author?.username && typeof ev.text === "string" && (ev.channelId ?? ev.channel_id) != null) {
    const a = ev.author;
    const isStreamer = !!a.isStreamer;
    return {
      eventId: ev.id ?? undefined,
      channelId: String(ev.channelId ?? ev.channel_id),
      username: String(a.username),
      text: ev.text,
      roles: {
        streamer: isStreamer,
        mod: isStreamer || !!a.isModerator,
        subscriber: !!a.isSubscriber,
        bot: !!a.isBot,
      },
    };
  }
  return null;
}

// ---------- Presence and other stream events ----------
// Payloads beyond `enter_stream`/`leave_stream` { username } aren't documented; the kit logs the first few raw
// events of each type so bots can be adjusted once real ones are seen.

export type Presence = { eventId?: string; channelId: string; username: string; joined: boolean };

export function parsePresence(ev: any): Presence | null {
  const type = ev?.event === "UserPresence" || ev?.event === "StreamEvent" ? snake(ev.type) : ev?.type;
  if (type !== "enter_stream" && type !== "leave_stream") return null;
  const data = ev.data ?? parseJson(ev.metadata);
  const username = data?.username ?? data?.who ?? ev.username;
  const channelId = ev.channel_id ?? ev.channelId;
  if (!username || !channelId) return null;
  return { eventId: ev.id ?? undefined, channelId: String(channelId), username: String(username), joined: type === "enter_stream" };
}

/**
 * Joystick's own names, seen in real events (2026-12-08): `started` when a stream goes live; `stream_ending`, then
 * `ended` about a minute and a half later, when it stops. Each carries the streamer's name in `data.who`.
 */
const START_NAMES = new Set(["started", "went_live", "go_live"]);
const END_NAMES = new Set(["ended", "went_offline", "go_offline"]);

/**
 * What a stream event says about the channel being live: true for a start, false for an end, undefined for anything
 * else. Joystick's names are matched exactly (START_NAMES, END_NAMES); names with "stream" in them ("stream_ending",
 * "livestream_ended") loosely, end first ("livestream_ended" contains both words). Every bot reads stream starts and
 * ends through this (isStreamStart, isStreamEnd), so a name Joystick adds is taught here once.
 */
export function liveChange(type: string): boolean | undefined {
  const t = type.toLowerCase();
  if (/stream/.test(t) ? /(end|stop|offline|over|finish)/.test(t) : END_NAMES.has(t)) return false;
  if (/stream/.test(t) ? /(start|began|begin|online|live)/.test(t) : START_NAMES.has(t)) return true;
  return undefined;
}
/** A stream started (Joystick sends `started`). An end (`stream_ending`, then `ended`) can come twice: handle it once. */
export const isStreamStart = (type: string) => liveChange(type) === true;
export const isStreamEnd = (type: string) => liveChange(type) === false;

/** Any other stream event: followed, subscribed, started, stream_ending, ended, wheel_spin_claimed, ... */
export type StreamEvent = { type: string; eventId?: string; channelId: string; username?: string; data: Record<string, any>; text?: string };

const snake = (t: unknown) =>
  String(t ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();

const HANDLED = new Set(["new_message", "tipped", "enter_stream", "leave_stream", "ping", "welcome", "confirm_subscription", "reject_subscription", "disconnect"]);

export function parseStreamEvent(ev: any): StreamEvent | null {
  const legacy = ev?.event === "StreamEvent";
  const type = legacy ? snake(ev.type) : typeof ev?.type === "string" ? ev.type : "";
  if (!type || HANDLED.has(type)) return null;
  const channelId = ev.channel_id ?? ev.channelId;
  if (!channelId) return null;
  const data = (legacy ? parseJson(ev.metadata) : ev.data) ?? {};
  const fromText = typeof ev.text === "string" && /^(followed|subscribed|gifted_subscriptions)$/.test(type) ? ev.text.split(/\s+/)[0] : undefined;
  const username = data.who ?? data.username ?? data.follower ?? data.subscriber ?? fromText;
  return { type, eventId: ev.id ?? undefined, channelId: String(channelId), username: username ? String(username) : undefined, data, text: ev.text };
}
