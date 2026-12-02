DROP TRIGGER webhook_confirmed_merge;
--> statement-breakpoint
CREATE TABLE confirmed_work_item_merge (
  id INTEGER PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  work_item_id TEXT NOT NULL,
  issue_native_id TEXT,
  pull_request_number INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX confirmed_work_item_merge_identity ON confirmed_work_item_merge(repository_id,work_item_id,pull_request_number);
--> statement-breakpoint
INSERT INTO confirmed_work_item_merge(repository_id,work_item_id,issue_native_id,pull_request_number)
SELECT repository_id,id,issue_native_id,confirmed_merge_pr_number FROM work_item
WHERE confirmed_merge_pr_number IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER record_confirmed_work_item_merge AFTER UPDATE OF confirmed_merge_pr_number ON work_item
WHEN NEW.confirmed_merge_pr_number IS NOT NULL AND NEW.confirmed_merge_pr_number IS NOT OLD.confirmed_merge_pr_number
BEGIN
  INSERT INTO confirmed_work_item_merge(repository_id,work_item_id,issue_native_id,pull_request_number)
  VALUES(NEW.repository_id,NEW.id,NEW.issue_native_id,NEW.confirmed_merge_pr_number)
  ON CONFLICT(repository_id,work_item_id,pull_request_number) DO NOTHING;
END;
--> statement-breakpoint
-- Earlier confirmations were already handled by the delivery trigger.
UPDATE repository_subscription SET observed = (
  SELECT json_group_array(CAST(id AS TEXT)) FROM confirmed_work_item_merge
  WHERE repository_id = repository_subscription.repository_id
) WHERE event_type = 'pr_merged';
