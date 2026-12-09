CREATE TABLE `pending_events` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`channel_id` text NOT NULL,
	`payload` text NOT NULL,
	`received_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text
);
