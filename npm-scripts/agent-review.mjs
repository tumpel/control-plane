// GitHub refuses an APPROVE from the pull request's author, so a reviewer that
// shares the author's identity posts its verdict as a COMMENT. The verdict is
// the review body's first non-empty line.
export const approvesOwnPull = ({ review, pull_request: pull, repository }) => {
  if (review.state !== "commented") return false;
  if (review.user.login !== pull.user.login) return false;
  if (pull.head.repo?.full_name !== repository.full_name) return false;
  if (review.commit_id !== pull.head.sha) return false;
  const verdict = (review.body ?? "").split("\n").find((line) => line.trim()) ?? "";
  return /\bapproved?\b/i.test(verdict) && !/\bchanges\b|\bnot approved?\b/i.test(verdict);
};
