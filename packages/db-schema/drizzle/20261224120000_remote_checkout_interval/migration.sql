CREATE TABLE `remote_checkout_interval` (
	`id` text PRIMARY KEY,
	`attempt_id` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT `fk_remote_checkout_interval_attempt_id_remote_checkout_attempt_id_fk` FOREIGN KEY (`attempt_id`) REFERENCES `remote_checkout_attempt`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `remote_checkout_interval_attempt_id_idx` ON `remote_checkout_interval` (`attempt_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_checkout_interval_one_open_uidx` ON `remote_checkout_interval` (`attempt_id`) WHERE `ended_at` IS NULL;
