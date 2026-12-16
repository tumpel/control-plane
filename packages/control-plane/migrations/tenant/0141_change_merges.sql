-- bulk-data-reviewed: one repository url and one pull request number per merged change
CREATE TABLE change_merges (
  repository TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  PRIMARY KEY (repository, pull_number)
);
