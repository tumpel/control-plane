export const runIdOf = (env) => {
  if (env.TUMPEL_RUN_ID) return env.TUMPEL_RUN_ID;
  if (env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT) return `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  return null;
};
