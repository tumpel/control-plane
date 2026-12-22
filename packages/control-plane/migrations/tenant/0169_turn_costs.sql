-- bulk-data-reviewed: cost_basis holds one name of the CostBasis enum
ALTER TABLE turn_records ADD COLUMN cost_basis TEXT NOT NULL DEFAULT 'NotReported';
ALTER TABLE turn_records ADD COLUMN cost_micro_usd INTEGER NOT NULL DEFAULT 0;
