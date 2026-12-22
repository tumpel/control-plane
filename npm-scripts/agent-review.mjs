import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REVIEWER = "tumpel-dev[bot]";
const VERDICT_HEADER = /^\W*verdict:\W*(\w+)/i;
const DOC = /\.md$|^docs?\/.*\.(png|svg)$/;
const MAINTAINER = ["OWNER", "MEMBER", "COLLABORATOR"];
const VERDICT = { APPROVED: "success", CHANGES_REQUESTED: "failure" };
const KEEPS = { success: ["success"], failure: ["failure", "error"], pending: ["pending", "failure", "error"] };

export const docsOnly = (files) => files.every((file) => DOC.test(file));

export const humanVerdict = (review) =>
  review.user.type !== "Bot" && MAINTAINER.includes(review.author_association) ? VERDICT[review.state] : undefined;

export const agentVerdict = (review) => {
  if (review.user.login !== REVIEWER) return undefined;
  if (review.state !== "COMMENTED") return VERDICT[review.state];
  const word = (review.body ?? "").trim().split("\n")[0].match(VERDICT_HEADER)?.[1];
  if (!word) return undefined;
  return /^approved?$/i.test(word) ? "success" : "failure";
};

export const latestVerdict = (reviews, sha, verdict) =>
  reviews.findLast((review) => review.commit_id === sha && verdict(review));

export const keeps = (current, state) => KEEPS[state].includes(current);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repository, HEAD: head } = process.env;
  const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const [pull] = gh("--method", "GET", `repos/${repository}/pulls`, "-f", "state=open", "-f", `head=${head}`);
  if (pull) {
    const sha = pull.head.sha;
    git("fetch", "--quiet", "origin", sha);
    const files = git("diff", "--name-only", "--no-renames", "-z", `origin/${pull.base.ref}...${sha}`).split("\0");
    const [verdict, waiting] = docsOnly(files.filter(Boolean))
      ? [humanVerdict, "Waiting for a maintainer's approval"]
      : [agentVerdict, "Waiting for agent review"];
    const reviews = gh("--paginate", "--slurp", `repos/${repository}/pulls/${pull.number}/reviews`).flat();
    const review = latestVerdict(reviews, sha, verdict);
    const state = review ? verdict(review) : "pending";
    const { statuses } = gh(`repos/${repository}/commits/${sha}/status`);
    if (!keeps(statuses.find((status) => status.context === "agent-review")?.state, state)) {
      const outcome = state === "success" ? "Approved by" : "Changes requested by";
      const description = review ? `${outcome} ${review.user.login}` : waiting;
      gh(
        `repos/${repository}/statuses/${sha}`,
        "-f",
        `state=${state}`,
        "-f",
        "context=agent-review",
        "-f",
        `description=${description}`,
        "-f",
        `target_url=${review?.html_url ?? pull.html_url}`,
      );
    }
  }
}
