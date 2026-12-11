// Joystick gateway events, parsed into the shapes bots work with. Handles the v2 envelope and falls back to legacy v1.
// Field names here come from Joystick's developer docs and from real events; where the two differ, both are accepted.

export type Roles = { streamer: boolean; mod: boolean; subscriber: boolean; bot: boolean };
/**
 * `message` is the tipper's text: the tip menu item they picked, or what they typed after `!tip <amount>`.
 * A tip-menu purchase carries the item's title in `data.tip_menu_item`, next to `who`, `how_much` and `is_test`; a plain
 * tip sends it null. What a viewer typed after `!tip <amount>` is not in the event at all (seen on real tips): it is
 * only in their own chat line, and reaches `message` for bots that set `typedTipMessages`. Other likely field names
 * are still checked, skipping blank ones, in case Joystick starts sending it.
 */
export type Tip = {
  eventId?: string;
  channelId: string;
  username: string;
  amount: number;
  message?: string;
  /** Set when the tipper is on the channel's block list (only bots with `receiveBlockedTips` ever see these). */
  blocked?: boolean;
  /** Joystick's test tip (`data.is_test`), which a streamer sends to try their setup: no tokens moved. Only `onTestTip` sees these. */
  test?: true;
  /**
   * Which run of the handler this is for this tip, from 1. Above 1, an earlier run failed (or never finished): what it
   * did outside the bot's database, such as a whisper or a change kept only in memory, may already have happened.
   */
  attempt?: number;
  /** When the tip arrived (ms), on a run after the first. */
  receivedAt?: number;
};
/**
 * A chat message. `eventId` is the message's id: pass it to the moderation calls (delete, mute, ban).
 * `streamer` is the channel owner's username when Joystick sends it (v2 messages do), so bots can name the channel.
 * `roles.streamer` means the author is that owner, never just that they carry Joystick's streamer badge.
 * `visibility` is Joystick's own value; "public" is ordinary chat (and the default when Joystick sends none). A bot must
 * not answer anything else in public chat.
 */
export type Chat = {
  eventId?: string;
  channelId: string;
  username: string;
  text: string;
  roles: Roles;
  streamer?: string;
  visibility: string;
};
/** A viewer edited a message they already sent (`eventId` is the original message's id). Never runs a command. */
export type ChatEdit = Chat & { previousText?: string; editCount?: number };

/** An event's id as text (Joystick sends a UUID; anything else is made text so it compares the same everywhere). */
const eventId = (ev: any): string | undefined => (ev?.id == null || ev.id === "" ? undefined : String(ev.id));

const parseJson = (s: unknown): any => {
  if (typeof s !== "string") return s && typeof s === "object" ? s : {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};

const TIP_TEXT = /^(\S+)\s+tipped\s+(\d[\d,]*)\s+tokens?/i;

/** A token amount: a number, or digits as text, with or without thousands separators ("1,000"). NaN for anything else. */
function tokenCount(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  const s = v.trim();
  return /^\d+$/.test(s) || /^\d{1,3}(,\d{3})+$/.test(s) ? Number(s.replace(/,/g, "")) : NaN;
}

/** Whether an event is a tip by its type, whether or not its contents can be read. */
export const isTipEvent = (ev: any): boolean => ev?.type === "tipped" || (ev?.event === "StreamEvent" && ev?.type === "Tipped");

export function parseTip(ev: any): Tip | null {
  const isV2 = ev?.type === "tipped";
  const isV1 = ev?.event === "StreamEvent" && ev?.type === "Tipped";
  if (!isV2 && !isV1) return null;

  const data: any = isV2 ? (ev.data ?? {}) : parseJson(ev.metadata);
  const fromText = typeof ev.text === "string" ? ev.text.match(TIP_TEXT) : null;

  const username = data.who ?? data.username ?? fromText?.[1];
  const amount = tokenCount(data.how_much ?? data.amount ?? fromText?.[2]);
  const channelId = ev.channel_id ?? ev.channelId;

  if (!username || !channelId || !Number.isFinite(amount) || amount <= 0) return null;
  // The first field with words in it: a plain tip may send `tip_menu_item` blank, with the message elsewhere.
  const raw = [data.tip_menu_item, data.message, data.note, data.comment, data.tip_message].find((v) => typeof v === "string" && v.trim());
  const fromTextMessage = typeof ev.text === "string" ? ev.text.match(/tipped\s+\d+\s+tokens?\s*[:\-–]\s*(.+)$/i)?.[1] : undefined;
  const message = raw?.trim() || fromTextMessage?.trim() || undefined;
  const tip: Tip = { eventId: eventId(ev), channelId: String(channelId), username: String(username), amount, message };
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

/** A v2 chat payload (`new_message` and `edit_message` share one shape). */
function chatFromV2(ev: any): Chat | null {
  const { author, streamer, text, subscription } = ev.data;
  if (!author?.username || typeof text !== "string" || ev.channel_id == null) return null;
  const badges = badgeNames(author.badges);
  const streamerName = streamer?.username ? String(streamer.username).toLowerCase() : "";
  // Who owns the channel comes only from the streamer Joystick names on the message. Its `streamer` badge is not that:
  // a streamer chatting in someone else's channel carries it there too, which would give them the owner's commands and
  // control link. With no streamer named, nobody is taken for the owner.
  const isStreamer = streamerName !== "" && streamerName === String(author.username).toLowerCase();
  return {
    eventId: eventId(ev),
    channelId: String(ev.channel_id),
    username: String(author.username),
    text,
    roles: {
      streamer: isStreamer,
      mod: isStreamer || badges.includes("mod") || badges.includes("moderator"),
      subscriber: badges.includes("subscriber") || !!subscription,
      bot: badges.includes("bot") || !!author.isBot,
    },
    ...(streamer?.username ? { streamer: String(streamer.username) } : {}),
    visibility: typeof ev.data.visibility === "string" && ev.data.visibility ? ev.data.visibility.toLowerCase() : "public",
  };
}

export function parseChat(ev: any): Chat | null {
  if (ev?.type === "new_message" && ev.data) return chatFromV2(ev);
  if (ev?.event === "ChatMessage" && ev.author?.username && typeof ev.text === "string" && (ev.channelId ?? ev.channel_id) != null) {
    const a = ev.author;
    const isStreamer = !!a.isStreamer;
    return {
      eventId: eventId(ev),
      channelId: String(ev.channelId ?? ev.channel_id),
      username: String(a.username),
      text: ev.text,
      roles: {
        streamer: isStreamer,
        mod: isStreamer || !!a.isModerator,
        subscriber: !!a.isSubscriber,
        bot: !!a.isBot,
      },
      visibility: "public",
    };
  }
  return null;
}

/** `edit_message`: the same shape as a new message, plus what it said before. Not in Joystick's docs; seen in real events. */
export function parseChatEdit(ev: any): ChatEdit | null {
  if (ev?.type !== "edit_message" || !ev.data) return null;
  const chat = chatFromV2(ev);
  if (!chat) return null;
  const { previous_text, edit_count } = ev.data;
  return {
    ...chat,
    ...(typeof previous_text === "string" ? { previousText: previous_text } : {}),
    ...(typeof edit_count === "number" ? { editCount: edit_count } : {}),
  };
}

/** `uninstalled`: the streamer removed the bot. Not in Joystick's docs; seen in real events. */
export function parseUninstall(ev: any): { eventId?: string; channelId: string } | null {
  if (ev?.type !== "uninstalled" || ev.channel_id == null) return null;
  return { eventId: eventId(ev), channelId: String(ev.channel_id) };
}

// ---------- Presence and other stream events ----------
// Joystick documents only `enter_stream`/`leave_stream` { username }. The first few events of every other type are
// logged by shape (field names and value types, never values), so a new or changed event shows up in the logs.

/**
 * Someone arrived in or left the stream. `since`: when their presence began (for a leave, how long they had been here);
 * the SDK fills it in from what it keeps (`rt.presence`), null when it didn't know they were here.
 */
export type Presence = { eventId?: string; channelId: string; username: string; joined: boolean; since?: number | null };

export function parsePresence(ev: any): Presence | null {
  const type = ev?.event === "UserPresence" || ev?.event === "StreamEvent" ? snake(ev.type) : ev?.type;
  if (type !== "enter_stream" && type !== "leave_stream") return null;
  const data = ev.data ?? parseJson(ev.metadata);
  const username = data?.username ?? data?.who ?? ev.username;
  const channelId = ev.channel_id ?? ev.channelId;
  if (!username || !channelId) return null;
  return { eventId: eventId(ev), channelId: String(channelId), username: String(username), joined: type === "enter_stream" };
}

/**
 * Stream start and end, by Joystick's exact names. Real events use `started` when a stream goes live and
 * `stream_ending`, then `ended` about a minute and a half later, when it stops; Joystick's docs name the start
 * `stream_started`, so that (and `stream_ended`) is accepted too. Each carries the streamer's name in `data.who`.
 * Only these names count: a new event that merely has "stream", "live" or "end" in its name says nothing about
 * whether the channel is live.
 */
const START_NAMES = new Set(["started", "stream_started"]);
const END_NAMES = new Set(["stream_ending", "ended", "stream_ended"]);

/** What a stream event says about the channel being live: true for a start, false for an end, undefined otherwise. */
export function liveChange(type: string): boolean | undefined {
  const t = type.toLowerCase();
  if (END_NAMES.has(t)) return false;
  if (START_NAMES.has(t)) return true;
  return undefined;
}
/** A stream started. An end (`stream_ending`, then `ended`) arrives twice: handle it once. */
export const isStreamStart = (type: string) => liveChange(type) === true;
export const isStreamEnd = (type: string) => liveChange(type) === false;

/**
 * The payloads of stream events as real events carried them (`who` and the other username fields are Joystick
 * usernames). Joystick documents none of these fields, so read them defensively: `eventData` gives the payload typed,
 * and every field may still be missing.
 */
export type StreamEventData = {
  started: { who: string };
  stream_ending: { who: string };
  ended: { who: string };
  followed: { who: string };
  follower_count_updated: { number_of_followers: number };
  viewer_count_updated: { number_of_viewers: number };
  tip_goal_increased: { amount: number; by_user: string; current: number; previous: number };
  milestone_completed: { who: string; title: string; amount: number };
  tip_menu_item_locked: { title: string; amount: number };
  dropin_stream: { origin: string; number_of_viewers: number; destination_username: string };
  device_connected: Record<string, never>;
  device_disconnected: Record<string, never>;
  device_settings_updated: { levels: Record<string, unknown>; special: Record<string, unknown> };
};

/** The event's payload typed for `type`, or null when the event is some other type. */
export function eventData<T extends keyof StreamEventData>(ev: StreamEvent, type: T): Partial<StreamEventData[T]> | null {
  return ev.type === type ? (ev.data as Partial<StreamEventData[T]>) : null;
}

/**
 * Any other stream event: followed, subscribed, started, stream_ending, ended, wheel_spin_claimed, tip_goal_increased…
 * Joystick adds types over time, so every type it sends arrives here with its raw `data`. `username` is whoever the
 * event is about, when it names someone.
 */
export type StreamEvent = { type: string; eventId?: string; channelId: string; username?: string; data: Record<string, any>; text?: string };

const snake = (t: unknown) =>
  String(t ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();

const HANDLED = new Set(["new_message", "edit_message", "tipped", "enter_stream", "leave_stream", "uninstalled", "ping", "welcome", "confirm_subscription", "reject_subscription", "disconnect"]);

export function parseStreamEvent(ev: any): StreamEvent | null {
  const legacy = ev?.event === "StreamEvent";
  const type = legacy ? snake(ev.type) : typeof ev?.type === "string" ? ev.type : "";
  if (!type || HANDLED.has(type)) return null;
  const channelId = ev.channel_id ?? ev.channelId;
  if (!channelId) return null;
  const data = (legacy ? parseJson(ev.metadata) : ev.data) ?? {};
  const fromText = typeof ev.text === "string" && /^(followed|subscribed|gifted_subscriptions)$/.test(type) ? ev.text.split(/\s+/)[0] : undefined;
  const username = data.who ?? data.username ?? data.by_user ?? data.follower ?? data.subscriber ?? fromText;
  return { type, eventId: eventId(ev), channelId: String(channelId), username: username ? String(username) : undefined, data, text: ev.text };
}

/** An event's type as Joystick names it, cut short ("unknown" if it has none): safe for a log line or a span. */
export const eventType = (ev: any): string => String(ev?.type ?? ev?.event ?? "unknown").slice(0, 40);

/** A value's shape: field names and value types (`string(5)`), never the values. */
const shapeOf = (v: unknown, depth = 0): unknown => {
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) return depth > 3 ? "array" : v.slice(0, 3).map((x) => shapeOf(x, depth + 1));
  if (typeof v === "object") return depth > 3 ? "object" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shapeOf(x, depth + 1)]));
  if (typeof v === "string") return `string(${v.length})`;
  return typeof v;
};

/**
 * An event's shape, for logs: which fields Joystick sent and their types, without a username, chat text or tip
 * message ever reaching a log line.
 */
export const eventShape = (ev: any) => ({ type: ev?.type ?? ev?.event, text: shapeOf(ev?.text), data: shapeOf(ev?.data ?? ev?.metadata) });
