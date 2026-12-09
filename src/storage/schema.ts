import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// The SDK's own tables. A bot puts these in its Drizzle schema next to its own tables, so its migrations create both.
// Changing a column here means a new migration in every bot built on the SDK.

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

export const sdkSchema = { installs, seenEvents, channelSettings, blockedUsers };
