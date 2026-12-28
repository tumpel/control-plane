export const within = <Answer>(ms: number, what: string, answer: Promise<Answer>): Promise<Answer> => {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(`${what} gave no answer within ${ms / 1000} seconds`)), ms);
  return Promise.race([answer, late.promise]).finally(() => clearTimeout(timer));
};
