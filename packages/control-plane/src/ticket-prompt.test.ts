import assert from "node:assert/strict";
import { test } from "node:test";
import { ticketBranch } from "./ticket-prompt.ts";

test("the branch slug keeps 40 characters of the title, lower case, without a dash at either end", () => {
  assert.equal(
    ticketBranch({ number: 7, title: "  Add the GitHub repository and issue listings -- for the dashboard" }),
    "ticket/7-add-the-github-repository-and-issue-list",
  );
  assert.equal(
    ticketBranch({ number: 8, title: "Rename the session turn table column ab cd" }),
    "ticket/8-rename-the-session-turn-table-column-ab",
  );
});
