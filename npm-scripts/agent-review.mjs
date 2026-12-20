import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APPROVING_COMMENT = /\bverdict:\W*approved?\b/i;

export const approves = (review) =>
  review.user.type === "Bot" &&
  (review.state === "approved" || (review.state === "commented" && APPROVING_COMMENT.test(review.body ?? "")));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { review, repository } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (approves(review)) {
    execFileSync(
      "gh",
      [
        "api",
        `repos/${repository.full_name}/statuses/${review.commit_id}`,
        "-f",
        "state=success",
        "-f",
        "context=agent-review",
        "-f",
        `description=Approved by ${review.user.login}`,
        "-f",
        `target_url=${review.html_url}`,
      ],
      { stdio: "inherit" },
    );
  }
}
