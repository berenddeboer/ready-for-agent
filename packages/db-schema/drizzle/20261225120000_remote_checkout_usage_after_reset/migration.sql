-- Reset erases a Work Item but keeps the usage of its MicroVMs. SQLite cannot
-- change a foreign key, so both tables are rebuilt. The intervals are set aside
-- first, because dropping the attempts would cascade to them.
CREATE TABLE `__new_remote_checkout_attempt` (
	`id` text PRIMARY KEY,
	`work_item_id` text,
	`settings` text NOT NULL,
	`vm_id` text,
	`state` text,
	`started_at` integer,
	`terminated_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_remote_checkout_attempt_work_item_id_work_item_id_fk` FOREIGN KEY (`work_item_id`) REFERENCES `work_item`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO `__new_remote_checkout_attempt` (`id`, `work_item_id`, `settings`, `vm_id`, `state`, `started_at`, `terminated_at`, `created_at`, `updated_at`)
SELECT `id`, `work_item_id`, `settings`, `vm_id`, `state`, `started_at`, `terminated_at`, `created_at`, `updated_at` FROM `remote_checkout_attempt`;
--> statement-breakpoint
CREATE TABLE `__old_remote_checkout_interval` (
	`id` text PRIMARY KEY,
	`attempt_id` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
INSERT INTO `__old_remote_checkout_interval` (`id`, `attempt_id`, `state`, `started_at`, `ended_at`)
SELECT `id`, `attempt_id`, `state`, `started_at`, `ended_at` FROM `remote_checkout_interval` ORDER BY rowid;
--> statement-breakpoint
DROP TABLE `remote_checkout_interval`;--> statement-breakpoint
DROP TABLE `remote_checkout_attempt`;--> statement-breakpoint
ALTER TABLE `__new_remote_checkout_attempt` RENAME TO `remote_checkout_attempt`;--> statement-breakpoint
CREATE INDEX `remote_checkout_attempt_work_item_id_idx` ON `remote_checkout_attempt` (`work_item_id`);--> statement-breakpoint
CREATE TABLE `remote_checkout_interval` (
	`id` text PRIMARY KEY,
	`attempt_id` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT `fk_remote_checkout_interval_attempt_id_remote_checkout_attempt_id_fk` FOREIGN KEY (`attempt_id`) REFERENCES `remote_checkout_attempt`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `remote_checkout_interval` (`id`, `attempt_id`, `state`, `started_at`, `ended_at`)
SELECT `id`, `attempt_id`, `state`, `started_at`, `ended_at` FROM `__old_remote_checkout_interval` ORDER BY rowid;
--> statement-breakpoint
DROP TABLE `__old_remote_checkout_interval`;--> statement-breakpoint
CREATE INDEX `remote_checkout_interval_attempt_id_idx` ON `remote_checkout_interval` (`attempt_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_checkout_interval_one_open_uidx` ON `remote_checkout_interval` (`attempt_id`) WHERE `ended_at` IS NULL;
