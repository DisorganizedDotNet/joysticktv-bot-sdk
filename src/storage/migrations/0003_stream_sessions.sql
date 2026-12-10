CREATE TABLE `stream_sessions` (
	`channel_id` text NOT NULL,
	`number` integer NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	PRIMARY KEY(`channel_id`, `number`)
);
