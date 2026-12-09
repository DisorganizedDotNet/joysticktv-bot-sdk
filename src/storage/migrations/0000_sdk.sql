-- The SDK's tables as of its first release. IF NOT EXISTS, so a database whose tables were made by a bot's own
-- migrations (before the SDK shipped its own) is adopted as it is. Later changes are ordinary migrations after this.
CREATE TABLE IF NOT EXISTS `blocked_users` (
	`channel_id` text NOT NULL,
	`user_key` text NOT NULL,
	`username` text NOT NULL,
	`blocked_at` integer NOT NULL,
	PRIMARY KEY(`channel_id`, `user_key`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `channel_settings` (
	`channel_id` text PRIMARY KEY NOT NULL,
	`control_secret` text NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`scope` text,
	`streamer_name` text,
	`values` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `channel_settings_control_secret_unique` ON `channel_settings` (`control_secret`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `installs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`channel_id` text,
	`access_token` text NOT NULL,
	`refresh_token` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `seen_events` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL
);
