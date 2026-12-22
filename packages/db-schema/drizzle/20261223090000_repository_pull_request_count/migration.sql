ALTER TABLE repository ADD saved_pull_request_count integer;
--> statement-breakpoint
ALTER TABLE repository ADD pull_request_count_observed_at integer;
--> statement-breakpoint
ALTER TABLE repository ADD pull_request_count_attempted_at integer;
--> statement-breakpoint
ALTER TABLE repository ADD pull_request_count_attempt_id text;
