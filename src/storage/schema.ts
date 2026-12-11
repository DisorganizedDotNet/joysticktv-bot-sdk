import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// The SDK's own tables. The SDK creates and migrates them itself (src/storage/migrations, recorded in
// `__sdk_migrations`); a bot imports them from here only to query them, and keeps them out of its own Drizzle Kit config.
// Changing a column here means a new SDK migration (`bun run db:generate`).

export const installs = sqliteTable("installs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id"),
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

/** Event ids already handled, so an event delivered twice (a replay, a second connection) is only acted on once. */
export const seenEvents = sqliteTable("seen_events", {
  id: text("id").primaryKey(),
  at: integer("at").notNull(),
});

/**
 * Tips that have arrived and are not yet fully handled. A tip is written here before the bot's handler runs and removed
 * when it finishes, so a handler that fails, or a process that stops half-way, leaves the tip here to be tried again
 * instead of losing it. `payload` is the parsed tip (it names the viewer); rows are short-lived.
 */
export const pendingEvents = sqliteTable("pending_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  channelId: text("channel_id").notNull(),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  receivedAt: integer("received_at").notNull(),
  /** How many runs of the handler have started for it (0: held, none started yet). A run that never reports back still counts. */
  attempts: integer("attempts").notNull().default(0),
  /** Not before this time (ms): when it arrived plus a head start for the first run, then a growing wait per failure. */
  nextAttemptAt: integer("next_attempt_at").notNull(),
  /** The last failure, as `Name: message` (never viewer text: see the logging rule). */
  lastError: text("last_error"),
});

/**
 * Chat messages and whispers waiting to go out. A row is written when a message is queued and deleted the moment it
 * is sent (or dropped), so a restart doesn't lose what was waiting. The text can name viewers and a whisper can carry
 * a control link: nothing older than two minutes is ever sent, and what was left behind is deleted when the bot next
 * starts or within the hour.
 */
export const outgoingMessages = sqliteTable("outgoing_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),
  /** "tip", "command" or "whisper": decides its place in the queue. */
  kind: text("kind").notNull(),
  /** A whisper's recipient. */
  recipient: text("recipient"),
  text: text("text").notNull(),
  important: integer("important", { mode: "boolean" }).notNull().default(false),
  /** When it was queued (ms). */
  at: integer("at").notNull(),
});

/**
 * Each channel's streams, numbered from 1, as Joystick's start and end events and its stream status report them. The
 * open one (no `endedAt`) is the stream on now. Kept across restarts, so a bot that restarts mid-stream carries on in it.
 */
export const streamSessions = sqliteTable(
  "stream_sessions",
  {
    channelId: text("channel_id").notNull(),
    number: integer("number").notNull(),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at"),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.number] })],
);

/** Per-channel controls: the secret control-page link, pause, granted scopes and settings values. */
export const channelSettings = sqliteTable("channel_settings", {
  channelId: text("channel_id").primaryKey(),
  controlSecret: text("control_secret").notNull().unique(),
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  scope: text("scope"),
  /**
   * The channel owner's Joystick username, as their chat messages last named it, so whoever runs the bot can tell whose
   * channel a log line or bug report is about. Never written to logs.
   */
  streamerName: text("streamer_name"),
  values: text("values", { mode: "json" })
    .$type<Record<string, unknown>>()
    .notNull()
    .$defaultFn(() => ({})),
  updatedAt: integer("updated_at").notNull(),
});

/** Viewers the streamer blocked from using the bot's commands. */
export const blockedUsers = sqliteTable(
  "blocked_users",
  {
    channelId: text("channel_id").notNull(),
    userKey: text("user_key").notNull(),
    username: text("username").notNull(),
    blockedAt: integer("blocked_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.userKey] })],
);

/**
 * Who is in each channel's stream right now, by Joystick's enter and leave events: since when (`since`), and the last
 * sign they gave (`lastSeenAt`: arriving, or chatting or tipping while here). A row whose last sign is older than
 * `tuning.presenceStaleMs` no longer counts (a leave event Joystick never sent) and is cleared by the clean-up.
 */
export const viewerPresence = sqliteTable(
  "viewer_presence",
  {
    channelId: text("channel_id").notNull(),
    userKey: text("user_key").notNull(),
    username: text("username").notNull(),
    since: integer("since").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.userKey] })],
);

/** The SDK's own small facts that outlive a run, by key (e.g. `last_alive_at`: when the bot was last seen running). */
export const sdkMeta = sqliteTable("sdk_meta", {
  key: text("key").primaryKey(),
  value: integer("value").notNull(),
});

export const sdkSchema = { installs, seenEvents, pendingEvents, outgoingMessages, channelSettings, blockedUsers, streamSessions, sdkMeta, viewerPresence };

