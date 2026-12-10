-- The SDK's tables as of its first release. Later changes are ordinary migrations after this.
CREATE TABLE `blocked_users` (
	`channel_id` text NOT NULL,
	`user_key` text NOT NULL,
	`username` text NOT NULL,
	`blocked_at` integer NOT NULL,
	PRIMARY KEY(`channel_id`, `user_key`)
);
--> statement-breakpoint
CREATE TABLE `channel_settings` (
	`channel_id` text PRIMARY KEY NOT NULL,
	`control_secret` text NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`scope` text,
	`streamer_name` text,
	`values` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_settings_control_secret_unique` ON `channel_settings` (`control_secret`);--> statement-breakpoint
CREATE TABLE `installs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`channel_id` text,
	`access_token` text NOT NULL,
	`refresh_token` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `seen_events` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL
);
