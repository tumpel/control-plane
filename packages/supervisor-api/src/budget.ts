import {
  BUDGET_FIX,
  BUDGET_SECONDS,
  type Budget,
  type BudgetClient,
  hasRoom,
  logRefused,
  passedBudget,
} from "../../control-plane/src/budgets.ts";
import { problem } from "./problem.ts";

export interface BudgetEnv {
  EDGE_GUARD: Budget;
  HOST_BUDGET: Budget;
  ADDRESS_BUDGET: Budget;
}

export const overBudget = async (budget: Budget, client: BudgetClient): Promise<Response | null> => {
  if (await hasRoom(budget, client)) return null;
  logRefused(client);
  return problem(
    429,
    { code: "RateLimited", title: "Too many requests", detail: passedBudget(client), fix: BUDGET_FIX },
    { "retry-after": String(BUDGET_SECONDS) },
  );
};
