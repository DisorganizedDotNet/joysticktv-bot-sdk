import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// installs and seen_events match the tables the bots created with raw SQL before the kit existed, so a bot's first
// migration (CREATE TABLE IF NOT EXISTS) is a no-op on those databases. Don't change their columns in place.

export const installs = sqliteTable("installs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id"),
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

/** Event ids already handled, so a reconnect replay can't count a tip twice. */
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
   * The channel owner's Joystick username, as their chat messages last named it, so the operator can tell whose channel
   * a log line or bug report is about (scripts/whois.sh). Never written to logs.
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

export const kitSchema = { installs, seenEvents, channelSettings, blockedUsers };
