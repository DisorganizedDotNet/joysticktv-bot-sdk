CREATE TABLE `viewer_presence` (
	`channel_id` text NOT NULL,
	`user_key` text NOT NULL,
	`username` text NOT NULL,
	`since` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`channel_id`, `user_key`)
);
