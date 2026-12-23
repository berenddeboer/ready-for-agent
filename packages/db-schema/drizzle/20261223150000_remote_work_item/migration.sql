ALTER TABLE `work_item` ADD `remote` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE `remote_checkout_attempt` (
	`id` text PRIMARY KEY,
	`work_item_id` text NOT NULL,
	`settings` text NOT NULL,
	`vm_id` text,
	`state` text,
	`started_at` integer,
	`terminated_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_remote_checkout_attempt_work_item_id_work_item_id_fk` FOREIGN KEY (`work_item_id`) REFERENCES `work_item`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `remote_checkout_attempt_work_item_id_idx` ON `remote_checkout_attempt` (`work_item_id`);
