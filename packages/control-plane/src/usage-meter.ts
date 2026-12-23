import type { AdmitBudgetsSchema, TenantUsageMeasureSchema, TenantUsageSchema } from "@tumpel/schemas";
import type { z } from "zod";
import {
  type RateLimitKind,
  type TenantTier,
  type UsageBudget,
  type UsageWindow,
  windowEnd,
  windowStart,
} from "./limits.ts";
import type { TenantLimitRefusal } from "./tenant-api.ts";

type Measure = z.infer<typeof TenantUsageMeasureSchema>;
type AdmitBudgets = z.infer<typeof AdmitBudgetsSchema>;
type TenantUsage = z.infer<typeof TenantUsageSchema>;

export type SavedCounter = { measure: Measure; window: UsageWindow; start: number; used: number; signalled: number };

export type Rows = { readonly rowsRead: number; readonly rowsWritten: number };

type Counter = UsageBudget & SavedCounter;

export type UsageSignal = {
  event: "UsageNearLimit" | "UsageLimitReached";
  tier: TenantTier;
  measure: Measure;
  window: UsageWindow;
  used: number;
  limit: number;
  soft?: number;
  resetsAt: string;
};

const NONE = 0;
const NEAR = 1;
const REACHED = 2;

const refuses = ({ measure }: Counter, budgets: AdmitBudgets): boolean =>
  budgets === "All" || (budgets === "Reading" && measure !== "Writes" && measure !== "RowsWritten");

const sameCounter = (a: SavedCounter, b: SavedCounter): boolean => a.measure === b.measure && a.window === b.window;

const countersOf = (budgets: UsageBudget[], saved: SavedCounter[], now: number): Counter[] =>
  budgets.map((budget) => {
    const start = windowStart(budget.window, now);
    const kept = saved.find(
      (counter) => counter.measure === budget.measure && counter.window === budget.window && counter.start === start,
    );
    return { ...budget, start, used: kept?.used ?? 0, signalled: kept?.signalled ?? NONE };
  });

export class UsageMeter {
  private tier: TenantTier = "Configured";
  private counters: Counter[] = [];
  private readonly cursors: Rows[];
  private stored: SavedCounter[];
  private savedMinute: number | null = null;
  private unsaved = false;

  constructor(stored: SavedCounter[], cursors: Rows[]) {
    this.cursors = cursors;
    this.stored = stored;
  }

  rebudget(tier: TenantTier, budgets: UsageBudget[], now: number): void {
    this.roll(now);
    this.tier = tier;
    this.counters = countersOf(budgets, this.saved(now), now);
  }

  private saved(now: number): SavedCounter[] {
    const held = this.counters.map(({ measure, window, start, used, signalled }) => ({
      measure,
      window,
      start,
      used,
      signalled,
    }));
    const kept = this.stored.filter(
      (counter) =>
        counter.start === windowStart(counter.window, now) && !held.some((current) => sameCounter(current, counter)),
    );
    return [...held, ...kept];
  }

  private roll(now: number): void {
    for (const counter of this.counters) {
      const start = windowStart(counter.window, now);
      if (start === counter.start) continue;
      counter.start = start;
      counter.used = 0;
      counter.signalled = NONE;
    }
  }

  spent(budgets: AdmitBudgets, now: number): TenantLimitRefusal | null {
    this.roll(now);
    const counter = this.counters.find((held) => refuses(held, budgets) && held.used >= held.hard);
    if (counter === undefined) return null;
    return {
      refusal: "TenantLimitReached",
      tier: this.tier,
      measure: counter.measure,
      window: counter.window,
      used: counter.used,
      limit: counter.hard,
      resetsAt: new Date(windowEnd(counter.window, now)).toISOString(),
    };
  }

  count(admitted: RateLimitKind | null, now: number): UsageSignal[] {
    this.roll(now);
    const drained = this.cursors.splice(0);
    const added: Record<Measure, number> = {
      Requests: admitted === null ? 0 : 1,
      Writes: admitted === null || admitted === "Reads" ? 0 : 1,
      RowsWritten: drained.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
      RowsRead: drained.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
    };
    this.unsaved = true;
    const signals: UsageSignal[] = [];
    for (const counter of this.counters) {
      counter.used += added[counter.measure];
      const signal = {
        tier: this.tier,
        measure: counter.measure,
        window: counter.window,
        used: counter.used,
        limit: counter.hard,
        resetsAt: new Date(windowEnd(counter.window, now)).toISOString(),
      };
      if (counter.signalled < NEAR && counter.used >= counter.soft) {
        counter.signalled = NEAR;
        signals.push({ event: "UsageNearLimit", ...signal, soft: counter.soft });
      }
      if (counter.signalled < REACHED && counter.used >= counter.hard) {
        counter.signalled = REACHED;
        signals.push({ event: "UsageLimitReached", ...signal });
      }
    }
    return signals;
  }

  usage(now: number): TenantUsage {
    this.roll(now);
    return {
      tier: this.tier,
      counters: this.counters.map((counter) => ({
        measure: counter.measure,
        window: counter.window,
        used: counter.used,
        limit: counter.hard,
        resetsAt: new Date(windowEnd(counter.window, now)).toISOString(),
      })),
    };
  }

  saveDue(now: number): SavedCounter[] | null {
    if (!this.unsaved) return null;
    const minute = windowStart("Minute", now);
    if (minute === this.savedMinute) return null;
    this.savedMinute = minute;
    this.unsaved = false;
    this.stored = this.saved(now);
    return this.stored;
  }
}
