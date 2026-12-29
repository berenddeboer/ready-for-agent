-- Work Items parked because their MicroVM cannot receive a newer GitHub login
-- were told to Reset. Report them as Retry now handles them.
UPDATE `step_run`
SET `reason_code` = 'remote_checkout_lost',
    `reason_message` = 'The MicroVM runs an earlier worker image that cannot receive your current GitHub login. Deploy the current worker image with `ready-for-agent sandbox deploy`, then Retry. When this work needs a checkout, Retry replaces the MicroVM with one of the pushed branch, or starts over from the default branch without one. Files and commits that were not pushed are then lost. The Work Item, its pull request and its Session are kept.'
WHERE `status` = 'failed'
  AND `reason_code` = 'handler_failed'
  AND `reason_message` LIKE '%The MicroVM runs an earlier worker image that cannot receive your current GitHub login.%'
  AND `work_item_id` IN (
    SELECT `id` FROM `work_item`
    WHERE `remote` = 1
      AND `state` NOT IN ('complete', 'failed', 'needs_human', 'abandoned')
  );
