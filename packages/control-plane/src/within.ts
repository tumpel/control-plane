export const within = <Answer>(ms: number, what: string, answer: Promise<Answer>): Promise<Answer> => {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new Error(`${what} gave no answer within ${ms / 1000} seconds`);
    late.reject(Object.assign(error, { retryable: true }));
  }, ms);
  return Promise.race([answer, late.promise]).finally(() => clearTimeout(timer));
};
