-- bulk-data-reviewed: details holds the one sentence a host gives for not being healthy, and the next report replaces it
ALTER TABLE host_reports ADD COLUMN details TEXT NOT NULL DEFAULT '{}';
