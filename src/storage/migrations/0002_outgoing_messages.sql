CREATE TABLE `outgoing_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`channel_id` text NOT NULL,
	`kind` text NOT NULL,
	`recipient` text,
	`text` text NOT NULL,
	`important` integer DEFAULT false NOT NULL,
	`at` integer NOT NULL
);
