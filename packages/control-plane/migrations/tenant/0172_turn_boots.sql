-- bulk-data-reviewed: boot holds the digests that name the released image a box disk was booted on, and on a running turn the digest of its checkout
ALTER TABLE turn_records ADD COLUMN boot TEXT NOT NULL DEFAULT '{}';
ALTER TABLE session_records ADD COLUMN boot TEXT NOT NULL DEFAULT '{}';
