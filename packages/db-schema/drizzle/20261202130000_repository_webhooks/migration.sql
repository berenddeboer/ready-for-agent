CREATE TABLE repository_subscription (
  id TEXT PRIMARY KEY NOT NULL,
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  destination TEXT NOT NULL,
  event_type TEXT NOT NULL,
  observed TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE UNIQUE INDEX repository_subscription_filter ON repository_subscription(repository_id,destination,event_type);
--> statement-breakpoint
CREATE TABLE webhook_intake_projection (
  repository_id TEXT PRIMARY KEY NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  issues TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE webhook_delivery (
  id TEXT PRIMARY KEY NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES repository_subscription(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX webhook_delivery_due ON webhook_delivery(available_at);
--> statement-breakpoint
ALTER TABLE work_item ADD COLUMN confirmed_merge_pr_number INTEGER;
--> statement-breakpoint
CREATE TRIGGER webhook_confirmed_merge AFTER UPDATE OF confirmed_merge_pr_number ON work_item
WHEN NEW.confirmed_merge_pr_number IS NOT NULL AND NEW.confirmed_merge_pr_number IS NOT OLD.confirmed_merge_pr_number
BEGIN
  INSERT INTO webhook_delivery(id, subscription_id, payload)
  SELECT lower(hex(randomblob(16))), id, json_object(
    'workItemId', NEW.id, 'issueNativeId', NEW.issue_native_id,
    'pullRequestNumber', NEW.confirmed_merge_pr_number)
  FROM repository_subscription WHERE repository_id = NEW.repository_id AND event_type = 'pr_merged';
END;
