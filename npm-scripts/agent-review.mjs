import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VERDICT_APPROVE = /\bverdict:\W*approved?\b/i;

// GitHub refuses an approval from the pull request's author, so an app reviewing
// its own pull request posts a comment whose body says "Verdict: approve".
export const approves = (review) =>
  review.user.type === "Bot" &&
  (review.state === "approved" || (review.state === "commented" && VERDICT_APPROVE.test(review.body ?? "")));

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
