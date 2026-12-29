-- bulk-data-reviewed: prompt_id is the id in the name of the file that holds the prompt, and empty as long as the prompt column holds the text
ALTER TABLE triggers ADD COLUMN prompt_id TEXT NOT NULL DEFAULT '';
ALTER TABLE subscription_records ADD COLUMN prompt_id TEXT NOT NULL DEFAULT '';
ALTER TABLE queued_start_subscriptions ADD COLUMN prompt_id TEXT NOT NULL DEFAULT '';
