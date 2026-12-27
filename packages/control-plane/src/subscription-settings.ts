import { SubscriptionSettingsSchema } from "@tumpel/schemas";
import type { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";

export type SubscriptionSettings = z.infer<typeof SubscriptionSettingsSchema>;
type TenantDb = DurableDb<typeof tenantSchema>;

const { subscriptionSettings } = tenantSchema;

const BUILT_IN: SubscriptionSettings = {
  events: [
    "SubscriptionEnded",
    "QuestionAsked",
    "TurnFailed",
    "SessionFailed",
    "StartRefused",
    "CapacityAvailable",
    "SoftLimitPassed",
    "WakeTriggersNearLimit",
  ],
};

export const subscriptionSettingsOf = (db: TenantDb): SubscriptionSettings => {
  const row = db.select({ events: subscriptionSettings.events }).from(subscriptionSettings).get();
  return row === undefined ? BUILT_IN : SubscriptionSettingsSchema.parse({ events: JSON.parse(row.events) });
};

export const writeSubscriptionSettings = (db: TenantDb, settings: SubscriptionSettings): void => {
  const events = JSON.stringify([...new Set(settings.events)]);
  db.insert(subscriptionSettings)
    .values({ singleton: 1, events })
    .onConflictDoUpdate({ target: subscriptionSettings.singleton, set: { events } })
    .run();
};
