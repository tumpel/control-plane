import { WAKE_TRIGGER_LIMITS } from "./limits.ts";
import type { NewTenantEvent } from "./tenant-events.ts";

type Wake = { readonly sessionId: string };
type WakeSignal = Extract<NewTenantEvent, { event: "WakeTriggersNearLimit" }>;

const HOLDERS = 10;

const holdersOf = (wakes: readonly Wake[]): WakeSignal["holders"] => {
  const held = new Map<string, number>();
  for (const { sessionId } of wakes) held.set(sessionId, (held.get(sessionId) ?? 0) + 1);
  return [...held]
    .map(([sessionId, used]) => ({ sessionId, used }))
    .sort((a, b) => b.used - a.used)
    .slice(0, HOLDERS);
};

export const wakeSignals = (
  signalled: ReadonlySet<string>,
  sessionId: string,
  before: readonly Wake[],
  after: readonly Wake[],
): { signalled: ReadonlySet<string>; signals: WakeSignal[] } => {
  const next = new Set(signalled);
  const ofSession = (wake: Wake): boolean => wake.sessionId === sessionId;
  const scopes = [
    { scope: "Session", key: sessionId, had: before.filter(ofSession), has: after.filter(ofSession) },
    { scope: "Tenant", key: "Tenant", had: before, has: after },
  ] as const;
  const signals = scopes.flatMap(({ scope, key, had, has }): WakeSignal[] => {
    const { soft, hard } = WAKE_TRIGGER_LIMITS[scope];
    if (had.length <= soft / 2) next.delete(key);
    if (has.length <= had.length || has.length <= soft || next.has(key)) return [];
    next.add(key);
    const holders = holdersOf(has);
    return [{ event: "WakeTriggersNearLimit", sessionId, scope, used: has.length, soft, hard, holders }];
  });
  return { signalled: next, signals };
};
