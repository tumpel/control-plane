import {
  type CompleteSubscriptionResultSchema,
  type CreateSubscriptionInputSchema,
  type CreateSubscriptionResultSchema,
  type PauseSubscriptionResultSchema,
  type ResumeSubscriptionResultSchema,
  type SubscriptionFilterSchema,
  type SubscriptionPauseReasonSchema,
  SubscriptionSchema,
} from "@tumpel/schemas";
import { eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import {
  DELIVERY_BATCH,
  type DeliveryBatch,
  type DeliveryEvent,
  deliveryPrompt,
  subscriptionPrompt,
} from "./delivery-prompt.ts";
import type { HostRecord } from "./hosts";
import { newId } from "./id.ts";
import { carries, placeOn, pressureOn } from "./placement.ts";
import type { HostArchitecture } from "./releases.ts";
import { epochMillis } from "./tenant-alarm.ts";
import { endOfLog, type NewTenantEvent, oldestKept } from "./tenant-events.ts";
import {
  type FragmentPrompt,
  type Launch,
  type OfferedPrompt,
  type ReleaseCode,
  type Session,
  TenantSessions,
  type TurnRow,
  type TurnSettled,
} from "./tenant-sessions.ts";
import { capacityFailure, nonTransientPauseMessage, REPEATED_NON_TRANSIENT_FAILURE_LIMIT } from "./turn-failures.ts";

export type Subscription = z.infer<typeof SubscriptionSchema>;
type SubscriptionCreate = z.infer<typeof CreateSubscriptionInputSchema>["subscription"];
type SubscriptionFilter = z.infer<typeof SubscriptionFilterSchema>;
type PauseReason = z.infer<typeof SubscriptionPauseReasonSchema>;
type EndReason = Extract<Subscription, { state: "Ended" }>["reason"];
type Created = z.infer<typeof CreateSubscriptionResultSchema>["created"];
type Paused = z.infer<typeof PauseSubscriptionResultSchema>["paused"];
type Resumed = z.infer<typeof ResumeSubscriptionResultSchema>["resumed"];
type Completed = z.infer<typeof CompleteSubscriptionResultSchema>["completed"];

const DELIVERY_FAILURE_LIMIT = 3;
const CARRIER = "COALESCE((SELECT f.head_turn_id FROM turn_folds AS f WHERE f.turn_id = st.turn_id), st.turn_id)";
type SavedBatch = { kind: "Saved"; prompt: string; lastEventId: number; failedTurnId: string | null };
const FAILURE_CATEGORIES = {
  CrewFailing: { column: "crew_failures_in_a_row", limit: 10 },
  StartsRefused: { column: "start_refusals_in_a_row", limit: 10 },
} as const;

type SubscriptionRow = {
  subscription_id: string;
  session_id: string;
  prompt: string;
  goal: string;
  expires_at: string;
  cursor_event_id: number;
  crew_failures_in_a_row: number;
  delivery_failures_in_a_row: number;
  state: Subscription["state"];
  variant: string;
  created_at: number;
  updated_at: number;
  events: string;
  crew_tags: string;
};

const SUBSCRIPTION_STATES = `WITH paused (subscription_id, state, variant) AS (
  SELECT subscription_id, 'Paused', json_object('state', 'Paused',
    'reason', json_object('kind', 'ByRequest', 'message', message), 'pausedAt', paused_at) FROM subscription_requested_pauses
  UNION ALL SELECT subscription_id, 'Paused', json_object('state', 'Paused',
    'reason', json_object('kind', 'DeliveryFailed', 'turnId', turn_id), 'pausedAt', paused_at) FROM subscription_delivery_failed_pauses
  UNION ALL SELECT subscription_id, 'Paused', json_object('state', 'Paused',
    'reason', json_object('kind', 'CreditExhausted', 'turnId', turn_id), 'pausedAt', paused_at) FROM subscription_credit_exhausted_pauses
  UNION ALL SELECT subscription_id, 'Paused', json_object('state', 'Paused',
    'reason', json_object('kind', 'CrewFailing'), 'pausedAt', paused_at) FROM subscription_crew_failing_pauses
  UNION ALL SELECT subscription_id, 'Paused', json_object('state', 'Paused',
    'reason', json_object('kind', 'StartsRefused'), 'pausedAt', paused_at) FROM subscription_starts_refused_pauses
), states (subscription_id, state, variant) AS (
  SELECT subscription_id, 'Active', json_object('state', 'Active') FROM subscription_actives
  UNION ALL SELECT subscription_id, state, variant FROM paused
  UNION ALL SELECT subscription_id, 'Ended', json_object('state', 'Ended', 'reason', reason, 'endedAt', ended_at) FROM subscription_ends
)`;

const crewMatch = (subscription: string, session: string, tags: string): string =>
  `${session} != (SELECT session_id FROM subscriptions WHERE subscription_id = ${subscription})
  AND (json_extract(e.payload, '$.event') = 'SessionArchived' OR NOT EXISTS (SELECT 1 FROM subscriptions AS own
    JOIN subscription_actives AS oa ON oa.subscription_id = own.subscription_id WHERE own.session_id = ${session}))
  AND NOT EXISTS (SELECT 1 FROM subscription_crew_tags AS c WHERE c.subscription_id = ${subscription}
    AND c.tag NOT IN (SELECT value FROM json_each(${tags})))`;

const SUBSCRIPTION_SELECT = `${SUBSCRIPTION_STATES} SELECT s.subscription_id, s.session_id, s.prompt, s.goal, s.expires_at, s.cursor_event_id,
  s.crew_failures_in_a_row, s.delivery_failures_in_a_row, st.state, st.variant, s.created_at, s.updated_at,
  (SELECT json_group_array(event) FROM (SELECT event FROM subscription_events WHERE subscription_id = s.subscription_id ORDER BY event)) AS events,
  (SELECT json_group_array(tag) FROM (SELECT tag FROM subscription_crew_tags WHERE subscription_id = s.subscription_id ORDER BY tag)) AS crew_tags
  FROM subscriptions AS s JOIN states AS st ON st.subscription_id = s.subscription_id`;

const STATE_TABLES = [
  "subscription_actives",
  "subscription_requested_pauses",
  "subscription_delivery_failed_pauses",
  "subscription_credit_exhausted_pauses",
  "subscription_crew_failing_pauses",
  "subscription_starts_refused_pauses",
];

const LIVE_SUBSCRIPTIONS = `SELECT subscription_id FROM subscriptions AS s
  WHERE NOT EXISTS (SELECT 1 FROM subscription_ends AS e WHERE e.subscription_id = s.subscription_id)`;

const toSubscription = (tenantId: string, row: SubscriptionRow): Subscription => {
  const base = {
    subscriptionId: row.subscription_id,
    tenantId,
    sessionId: row.session_id,
    prompt: row.prompt,
    goal: row.goal,
    events: JSON.parse(row.events),
    crewTags: JSON.parse(row.crew_tags),
    expiresAt: row.expires_at,
    cursorEventId: row.cursor_event_id,
    crewFailuresInARow: row.crew_failures_in_a_row,
    deliveryFailuresInARow: row.delivery_failures_in_a_row,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return SubscriptionSchema.parse({ ...base, ...JSON.parse(row.variant) });
};

const refusalMatch = (subscription: string, event: string): string =>
  `(json_extract(${event}.payload, '$.caller.sessionId') = (SELECT session_id FROM subscriptions WHERE subscription_id = ${subscription})
  OR (NOT EXISTS (SELECT 1 FROM subscriptions AS own JOIN subscription_actives AS oa ON oa.subscription_id = own.subscription_id
      WHERE own.session_id = json_extract(${event}.payload, '$.caller.sessionId'))
    AND NOT EXISTS (SELECT 1 FROM subscription_crew_tags AS c WHERE c.subscription_id = ${subscription}
      AND c.tag NOT IN (SELECT value FROM json_each(${event}.payload, '$.crewTags')))))`;

const nothingToWake = (subscription: string, session: string): string =>
  `NOT EXISTS (SELECT 1 FROM turns AS q WHERE q.session_id = ${session} AND q.state IN ('Offered', 'Running'))
  AND NOT EXISTS (SELECT 1 FROM turns AS t
    WHERE t.state IN ('Offered', 'Running') AND t.session_id != ${session}
      AND NOT EXISTS (SELECT 1 FROM subscription_crew_tags AS c WHERE c.subscription_id = ${subscription}
        AND NOT EXISTS (SELECT 1 FROM session_tags AS st WHERE st.session_id = t.session_id AND st.tag = c.tag))
      AND NOT EXISTS (SELECT 1 FROM subscriptions AS own
        JOIN subscription_actives AS oa ON oa.subscription_id = own.subscription_id
        WHERE own.session_id = t.session_id))
  AND NOT EXISTS (SELECT 1 FROM trigger_session_targets AS tt
    JOIN triggers AS tr ON tr.trigger_id = tt.trigger_id
    WHERE tt.session_id = ${session}
      AND (tr.source != 'Schedule'
        OR (EXISTS (SELECT 1 FROM trigger_schedule_dues AS d WHERE d.trigger_id = tr.trigger_id)
          AND NOT EXISTS (SELECT 1 FROM trigger_schedule_pauses AS p WHERE p.trigger_id = tr.trigger_id))))`;

const eventMatch = (subscription: string, crew: string): string =>
  `CASE json_extract(e.payload, '$.event')
    WHEN 'StartRefused' THEN ${refusalMatch(subscription, "e")}
    WHEN 'CapacityAvailable' THEN EXISTS (SELECT 1 FROM subscription_room_signals AS s
      WHERE s.subscription_id = ${subscription} AND s.signal_event_id = e.event_id)
    WHEN 'SessionIdle' THEN EXISTS (SELECT 1 FROM subscription_idle_signals AS s
      WHERE s.subscription_id = ${subscription} AND s.signal_event_id = e.event_id) OR ${crew}
    ELSE ${crew} END`;

const MATCHED_EVENTS = `SELECT e.event_id, e.payload, e.created_at FROM events AS e
  LEFT JOIN event_sessions AS es ON es.event_id = e.event_id
  WHERE e.event_id > ?2
    AND (
      (json_extract(e.payload, '$.event') = 'TriggerStartRefused'
        AND es.session_id = (SELECT session_id FROM subscriptions WHERE subscription_id = ?1))
      OR (json_extract(e.payload, '$.event') IN (SELECT event FROM subscription_events WHERE subscription_id = ?1)
        AND ${eventMatch("?1", `es.event_id IS NOT NULL AND (${crewMatch("?1", "es.session_id", "es.tags")})`)})
    )`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

export abstract class TenantSubscriptions extends TenantSessions {
  private due: Set<string> | null = null;
  private released = new Map<string, ReleaseCode>();
  private subscriptionAlarmDirty = false;

  protected takeSubscriptionAlarmDirty(): boolean {
    const dirty = this.subscriptionAlarmDirty;
    this.subscriptionAlarmDirty = false;
    return dirty;
  }

  protected getSubscription(tenantId: string, subscriptionId: string): Subscription | null {
    const row = this.subscriptionRow(subscriptionId);
    return row === null ? null : toSubscription(tenantId, row);
  }

  protected listSubscriptions(tenantId: string, filter: SubscriptionFilter): Subscription[] {
    return this.ctx.storage.sql
      .exec<SubscriptionRow>(
        `${SUBSCRIPTION_SELECT} WHERE (?1 IS NULL OR s.session_id = ?1) AND (?2 IS NULL OR st.state = ?2)
        ORDER BY s.created_at, s.subscription_id`,
        filter.sessionId ?? null,
        filter.state ?? null,
      )
      .toArray()
      .map((row) => toSubscription(tenantId, row));
  }

  protected createSubscription(tenantId: string, create: SubscriptionCreate, now: number): Created {
    const sql = this.ctx.storage.sql;
    const session = durableDb(this.ctx.storage, {}).get<{ state: string }>(
      query`SELECT state FROM sessions WHERE session_id = ${create.sessionId}`,
    );
    if (session === undefined) return { kind: "NotFound" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
    if (create.crewTags.length > 0) {
      const persona = this.sessionPersona(create.sessionId);
      if (persona === null) throw new Error(`session ${create.sessionId} has no persona`);
      if (!persona.tumpelMcp) {
        return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
      }
    }
    const subscriptionId = newId();
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO subscriptions (subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        subscriptionId,
        create.sessionId,
        create.prompt,
        create.goal,
        create.expiresAt,
        endOfLog(sql),
        now,
        now,
      );
      sql.exec("INSERT INTO subscription_actives (subscription_id) VALUES (?)", subscriptionId);
      for (const event of new Set(create.events)) {
        sql.exec("INSERT INTO subscription_events (subscription_id, event) VALUES (?, ?)", subscriptionId, event);
      }
      for (const tag of new Set(create.crewTags)) {
        sql.exec("INSERT INTO subscription_crew_tags (subscription_id, tag) VALUES (?, ?)", subscriptionId, tag);
      }
    });
    this.subscriptionAlarmDirty = true;
    return { kind: "Created", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected pauseSubscription(tenantId: string, subscriptionId: string, message: string, now: number): Paused {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    if (row.state === "Active") {
      this.ctx.storage.transactionSync(() => this.pause(row, { kind: "ByRequest", message }, now));
    }
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected resumeSubscription(tenantId: string, subscriptionId: string, now: number): Resumed {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    const sql = this.ctx.storage.sql;
    if (row.state === "Paused") {
      if (JSON.parse(row.crew_tags).length > 0) {
        const persona = this.sessionPersona(row.session_id);
        if (persona === null) throw new Error(`subscription ${subscriptionId} has no session ${row.session_id}`);
        if (!persona.tumpelMcp) {
          return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
        }
      }
      const oldest = oldestKept(sql, endOfLog(sql));
      if (row.cursor_event_id < oldest - 1) {
        return { kind: "CursorExpired", cursorEventId: row.cursor_event_id, oldestEventId: oldest };
      }
      this.ctx.storage.transactionSync(() => {
        this.clearState(subscriptionId);
        durableDb(this.ctx.storage, tenantSchema)
          .delete(tenantSchema.subscriptionSessionFailures)
          .where(eq(tenantSchema.subscriptionSessionFailures.subscriptionId, subscriptionId))
          .run();
        sql.exec("INSERT INTO subscription_actives (subscription_id) VALUES (?)", subscriptionId);
        sql.exec(
          "UPDATE subscriptions SET crew_failures_in_a_row = 0, delivery_failures_in_a_row = 0, start_refusals_in_a_row = 0, updated_at = ? WHERE subscription_id = ?",
          now,
          subscriptionId,
        );
        this.deliverIfDue(subscriptionId, now);
      });
    }
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected completeSubscription(tenantId: string, subscriptionId: string, now: number): Completed {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    this.ctx.storage.transactionSync(() => this.end(row, "GoalMet", now));
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected deleteSubscription(subscriptionId: string, now: number): boolean {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return false;
    this.ctx.storage.transactionSync(() => {
      this.cancelDelivery(row, now);
      this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE subscription_id = ?", subscriptionId);
    });
    this.subscriptionAlarmDirty = true;
    return true;
  }

  protected personaCrewSubscriptionIds(personaId: string): string[] {
    return durableDb(this.ctx.storage, {})
      .all<{ subscription_id: string }>(
        query`SELECT live.subscription_id FROM (${query.raw(LIVE_SUBSCRIPTIONS)}) AS live
          JOIN subscriptions AS s ON s.subscription_id = live.subscription_id
          JOIN sessions ON sessions.session_id = s.session_id
          WHERE sessions.persona_id = ${personaId}
            AND EXISTS (SELECT 1 FROM subscription_crew_tags AS c WHERE c.subscription_id = live.subscription_id)
          ORDER BY s.created_at, live.subscription_id`,
      )
      .map((row) => row.subscription_id);
  }

  protected expireSubscriptions(now: number): void {
    const due = this.ctx.storage.sql
      .exec<{ subscription_id: string }>(
        `SELECT s.subscription_id FROM (${LIVE_SUBSCRIPTIONS}) AS live
        CROSS JOIN subscriptions AS s ON s.subscription_id = live.subscription_id
        WHERE ${epochMillis("s.expires_at")} <= ?`,
        now,
      )
      .toArray();
    for (const { subscription_id: subscriptionId } of due) {
      const row = this.subscriptionRow(subscriptionId);
      if (row === null) throw new Error(`subscription ${subscriptionId} vanished while it expired`);
      this.ctx.storage.transactionSync(() => this.end(row, "Expired", now));
    }
  }

  protected crewTagsOf(sessionId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ tag: string }>(
        `SELECT DISTINCT c.tag FROM subscription_crew_tags AS c JOIN subscriptions AS s ON s.subscription_id = c.subscription_id
        JOIN subscription_actives AS a ON a.subscription_id = c.subscription_id
        WHERE s.session_id = ? ORDER BY c.tag`,
        sessionId,
      )
      .toArray()
      .map((row) => row.tag);
  }

  protected subscribed(sessionId: string): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM subscriptions AS s JOIN subscription_actives AS a ON a.subscription_id = s.subscription_id
          WHERE s.session_id = ?`,
          sessionId,
        )
        .toArray().length > 0
    );
  }

  protected override startTags(startedBy: Session["startedBy"], tags: string[]): string[] {
    if (startedBy.kind !== "Turn") return [...new Set(tags)].sort();
    return [...new Set([...this.crewTagsOf(startedBy.sessionId), ...tags])].sort();
  }

  protected override tumpelMcp(sessionId: string): boolean {
    return super.tumpelMcp(sessionId) || this.subscribed(sessionId);
  }

  protected async offerDue(tenantId: string): Promise<void> {
    await this.releaseRooms(tenantId);
    const due = this.due;
    this.due = new Set();
    if (due === null || due.size > 0) await this.offerHeld(tenantId, due === null ? null : [...due]);
  }

  protected deliverTriggerRefusal(sessionId: string, eventId: number, now: number): void {
    const { eventSessions, subscriptions, subscriptionActives } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.insert(eventSessions).values({ eventId, sessionId }).run();
    const active = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .where(eq(subscriptions.sessionId, sessionId))
      .all();
    for (const { subscriptionId } of active) this.deliverIfDue(subscriptionId, now);
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (!("sessionId" in event)) return eventId;
    if (event.event === "SessionFailed") {
      for (const row of this.openSubscriptions(event.sessionId)) this.end(row, event.event, now);
    }
    this.matchCrew(event, now);
    if (event.event === "SessionIdle") this.matchOwnIdle(eventId, event, now);
    return eventId;
  }

  private matchOwnIdle(eventId: number, event: Extract<NewTenantEvent, { event: "SessionIdle" }>, now: number): void {
    const sql = this.ctx.storage.sql;
    const db = durableDb(this.ctx.storage, {});
    const waiting = sql
      .exec<{ subscription_id: string }>(
        `SELECT s.subscription_id FROM subscriptions AS s
        JOIN subscription_actives AS a ON a.subscription_id = s.subscription_id
        JOIN subscription_events AS se ON se.subscription_id = s.subscription_id AND se.event = 'SessionIdle'
        WHERE s.session_id = ?1 AND ${nothingToWake("s.subscription_id", "?1")}
          AND NOT EXISTS (SELECT 1 FROM subscription_idle_wake_turns AS w
            WHERE w.subscription_id = s.subscription_id
              AND (w.turn_id = ?2 OR w.turn_id IN (SELECT turn_id FROM turn_folds WHERE head_turn_id = ?2)))
          AND NOT EXISTS (SELECT 1 FROM turns AS ft
            JOIN turn_failures AS ff ON ff.turn_id = ft.turn_id
            JOIN subscription_turns AS st ON st.turn_id = ft.turn_id
            WHERE ft.turn_id = ?2 AND ft.state = 'Failed' AND ff.reason = 'PlanLimitReached')
          AND NOT EXISTS (SELECT 1 FROM turn_resends AS r WHERE r.session_id = ?1)`,
        event.sessionId,
        event.turnId,
      )
      .toArray();
    for (const { subscription_id: subscriptionId } of waiting) {
      db.run(
        query`INSERT INTO subscription_idle_signals (subscription_id, signal_event_id)
          VALUES (${subscriptionId}, ${eventId})
          ON CONFLICT (subscription_id) DO UPDATE SET signal_event_id = excluded.signal_event_id`,
      );
      const wakeTurnId = this.deliverIfDue(subscriptionId, now);
      if (wakeTurnId !== null)
        db.run(
          query`INSERT INTO subscription_idle_wake_turns (turn_id, subscription_id)
            VALUES (${wakeTurnId}, ${subscriptionId}) ON CONFLICT (turn_id) DO NOTHING`,
        );
    }
  }

  protected override releaseRoom(hostId: string, code: ReleaseCode): void {
    if (!this.released.has(hostId)) this.released.set(hostId, code);
  }

  protected async hostAdmissionRaised(tenantId: string, hostId: string): Promise<void> {
    this.releaseRoom(hostId, "PoolExhausted");
    await this.releaseRooms(tenantId);
    await this.roomAvailable(tenantId, hostId, true);
  }

  private async releaseRooms(tenantId: string): Promise<void> {
    const released = this.released;
    this.released = new Map();
    if (released.size === 0) return;
    const db = durableDb(this.ctx.storage, {});
    const sized = db.get<{ sized: number | null }>(
      query`SELECT MAX(sized) AS sized FROM subscription_room_waits`,
    )?.sized;
    if (sized === null || sized === undefined) return;
    const hosts = sized === 1 ? await this.hostRecords(tenantId) : [];
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const [hostId, code] of released) this.releaseHost(tenantId, hosts, hostId, code, now);
    });
  }

  private releaseHost(tenantId: string, hosts: HostRecord[], hostId: string, code: ReleaseCode, now: number): void {
    const db = durableDb(this.ctx.storage, {});
    const waits = db.all<{ subscription_id: string; session_id: string; sized: number }>(
      query`SELECT w.subscription_id, s.session_id, w.sized
        FROM subscription_room_waits AS w JOIN subscriptions AS s ON s.subscription_id = w.subscription_id`,
    );
    const fitting = new Set(waits.filter((wait) => wait.sized === 0).map((wait) => wait.subscription_id));
    const host = hosts.find((each) => each.hostId === hostId);
    const sized = waits.some((wait) => wait.sized === 1);
    const heard = this.hostHeadroom(hostId);
    if (sized && heard !== undefined && !this.becamePresent(heard) && pressureOn(heard) === null) {
      for (const { subscription_id } of db.all<{ subscription_id: string }>(
        query`SELECT subscription_id FROM subscription_room_wait_hosts WHERE host_id = ${hostId}`,
      ))
        fitting.add(subscription_id);
    }
    if (sized && host !== undefined && host.placement !== "Paused") {
      const sizes = db.all<{
        subscription_id: string;
        architecture: HostArchitecture;
        box_memory_mib: number;
        box_disk_mib: number;
      }>(query`SELECT subscription_id, architecture, box_memory_mib, box_disk_mib FROM subscription_room_wait_sizes`);
      const usage = this.listHostUsage(tenantId).find((each) => each.hostId === hostId);
      const victims = this.heldBoxes().filter((box) => box.evictable && box.hostId === hostId);
      for (const wait of waits) {
        const fits = sizes.some(
          (size) =>
            size.subscription_id === wait.subscription_id &&
            carries(host, { architectures: [size.architecture] }) &&
            "evict" in
              placeOn(
                usage,
                host,
                { boxMemoryMib: size.box_memory_mib, boxDiskMib: size.box_disk_mib },
                victims.filter((box) => box.sessionId !== wait.session_id),
              ),
        );
        if (fits) fitting.add(wait.subscription_id);
      }
    }
    if (fitting.size === 0) return;
    const eventId = this.appendEvent({ event: "CapacityAvailable", hostId, code }, now);
    const ids = JSON.stringify([...fitting]);
    db.run(query`INSERT INTO subscription_room_signals (subscription_id, signal_event_id)
      SELECT value, ${eventId} FROM json_each(${ids}) WHERE true
      ON CONFLICT (subscription_id) DO UPDATE SET signal_event_id = excluded.signal_event_id`);
    db.run(query`DELETE FROM subscription_room_waits WHERE subscription_id IN (SELECT value FROM json_each(${ids}))`);
    for (const subscriptionId of fitting) this.deliverIfDue(subscriptionId, now);
  }

  protected recordRefused(
    event: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
    take?: () => boolean,
  ): void {
    this.ctx.storage.transactionSync(() => {
      if (take !== undefined && !take()) return;
      this.routeRefusal(this.appendEvent(event, now), event, launch, now);
    });
  }

  private routeRefusal(
    eventId: number,
    { operation, refusal: { code } }: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
  ): void {
    const room =
      operation === "Send" &&
      (code === "PoolExhausted" || code === "NoHostAvailable" || code === "HostDegraded" || code === "HostOffline");
    if (room && launch === null) throw new Error(`a ${code} refusal reached routing without the launch it refused`);
    const db = durableDb(this.ctx.storage, {});
    const recipients = db.all<{ subscription_id: string; active: number; listed: number; wait: number }>(
      query`WITH recipients AS (SELECT live.subscription_id,
        EXISTS (SELECT 1 FROM subscription_actives AS a WHERE a.subscription_id = live.subscription_id) AS active,
        EXISTS (SELECT 1 FROM subscription_events AS se
          WHERE se.subscription_id = live.subscription_id AND se.event = 'StartRefused') AS listed,
        (${Number(room)} AND EXISTS (SELECT 1 FROM subscription_events AS se
          WHERE se.subscription_id = live.subscription_id AND se.event = 'CapacityAvailable')) AS wait
        FROM (${query.raw(LIVE_SUBSCRIPTIONS)}) AS live CROSS JOIN events AS e
        WHERE e.event_id = ${eventId} AND ${query.raw(refusalMatch("live.subscription_id", "e"))})
        SELECT subscription_id, active, listed, wait FROM recipients WHERE active = 1 OR wait = 1 ORDER BY subscription_id`,
    );
    for (const { subscription_id: subscriptionId, active, listed, wait } of recipients) {
      if (wait === 1 && launch !== null) {
        db.run(query`INSERT INTO subscription_room_waits (subscription_id, sized)
          VALUES (${subscriptionId}, 1) ON CONFLICT (subscription_id) DO NOTHING`);
        if ("hostId" in launch)
          db.run(query`INSERT INTO subscription_room_wait_hosts (subscription_id, host_id)
            VALUES (${subscriptionId}, ${launch.hostId}) ON CONFLICT DO NOTHING`);
        else
          db.run(query`INSERT INTO subscription_room_wait_sizes (subscription_id, architecture, box_memory_mib, box_disk_mib)
            SELECT ${subscriptionId}, value, ${launch.box.boxMemoryMib}, ${launch.box.boxDiskMib}
            FROM json_each(${JSON.stringify(launch.architectures)}) WHERE true ON CONFLICT DO NOTHING`);
      }
      if (active === 1 && !this.countFailure(subscriptionId, "StartsRefused", now) && listed === 1) {
        this.deliverIfDue(subscriptionId, now);
      }
    }
  }

  private acknowledgeDelivery(subscriptionId: string, lastEventId: number): void {
    const db = durableDb(this.ctx.storage, {});
    db.run(query`
      UPDATE subscriptions SET cursor_event_id = ${lastEventId}
      WHERE subscription_id = ${subscriptionId} AND cursor_event_id < ${lastEventId}`);
    db.run(query`DELETE FROM subscription_room_signals
      WHERE subscription_id = ${subscriptionId} AND signal_event_id <= ${lastEventId}`);
    db.run(query`DELETE FROM subscription_idle_signals
      WHERE subscription_id = ${subscriptionId} AND signal_event_id <= ${lastEventId}`);
  }

  protected override promptSource(turnId: string): string {
    const [delivery] = this.ctx.storage.sql
      .exec<{ subscription_id: string }>("SELECT subscription_id FROM subscription_turns WHERE turn_id = ?", turnId)
      .toArray();
    if (delivery === undefined) return super.promptSource(turnId);
    return `the events of subscription ${delivery.subscription_id}`;
  }

  protected override resends(turnId: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM subscription_turns WHERE turn_id = ?", turnId).toArray().length === 0
    );
  }

  protected override survivesArchive(turnId: string): boolean {
    return (
      this.ctx.storage.sql.exec(`SELECT 1 FROM subscription_turns AS st WHERE ${CARRIER} = ?`, turnId).toArray()
        .length > 0
    );
  }

  private delivery(turnId: string): { subscription: SubscriptionRow; composed: number; prompt: string } | null {
    const [delivery] = this.ctx.storage.sql
      .exec<{ subscription_id: string; composed: number; prompt: string }>(
        `SELECT st.subscription_id, st.composed, t.prompt FROM subscription_turns AS st JOIN turns AS t USING (turn_id)
        WHERE st.turn_id = ?`,
        turnId,
      )
      .toArray();
    if (delivery === undefined) return null;
    const subscription = this.subscriptionRow(delivery.subscription_id);
    if (subscription === null) throw new Error(`delivery turn ${turnId} lost its subscription`);
    return { subscription, composed: delivery.composed, prompt: delivery.prompt };
  }

  protected override offeredPrompt(harness: string, turn: TurnRow): OfferedPrompt {
    const delivery = this.delivery(turn.turn_id);
    if (delivery === null) return super.offeredPrompt(harness, turn);
    if (delivery.composed === 1) return { kind: "Composed", prompt: delivery.prompt };
    const row = delivery.subscription;
    const batch = this.batch(row);
    if (batch.kind === "Malformed") {
      if (row.state === "Active") this.pause(row, { kind: "DeliveryFailed", turnId: turn.turn_id }, Date.now());
      return { kind: "Uncomposable", cause: batch.cause };
    }
    this.commitBatch(turn.turn_id, batch);
    return { kind: "Composed", prompt: batch.prompt };
  }

  protected override fragmentPrompt(turn: TurnRow): FragmentPrompt {
    const delivery = this.delivery(turn.turn_id);
    if (delivery === null) return super.fragmentPrompt(turn);
    if (delivery.composed === 1) return { kind: "Composed", prompt: delivery.prompt };
    const batch = this.batch(delivery.subscription);
    if (batch.kind === "Malformed") return { kind: "Uncomposable" };
    return { kind: "Composed", prompt: batch.prompt, commit: () => this.commitBatch(turn.turn_id, batch) };
  }

  private batch(row: SubscriptionRow): SavedBatch | { kind: "Malformed"; cause: string } {
    const sql = this.ctx.storage.sql;
    const subscriptionId = row.subscription_id;
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the tenant Durable Object composes a delivery turn but has no name");
    const plan = subscriptionPrompt(row.prompt, row.goal);
    const [failed] = sql
      .exec<{ turn_id: string; prompt: string; last_event_id: number }>(
        `SELECT st.turn_id, t.prompt, st.last_event_id FROM subscription_turns AS st JOIN turns AS t ON t.turn_id = st.turn_id
        JOIN turns AS carrier ON carrier.turn_id = ${CARRIER}
        WHERE st.subscription_id = ? AND st.composed = 1 AND carrier.state = 'Failed'`,
        subscriptionId,
      )
      .toArray();
    const batch: DeliveryBatch | null =
      failed === undefined
        ? deliveryPrompt(
            plan,
            tenantId,
            sql
              .exec<DeliveryEvent>(
                `${MATCHED_EVENTS} ORDER BY e.event_id LIMIT ?3`,
                subscriptionId,
                row.cursor_event_id,
                DELIVERY_BATCH,
              )
              .toArray(),
          )
        : { kind: "Batch", prompt: failed.prompt, lastEventId: failed.last_event_id };
    if (batch?.kind === "Malformed") return batch;
    return {
      kind: "Saved",
      prompt: batch?.prompt ?? plan,
      lastEventId: batch?.lastEventId ?? row.cursor_event_id,
      failedTurnId: failed?.turn_id ?? null,
    };
  }

  private commitBatch(turnId: string, batch: SavedBatch): void {
    const sql = this.ctx.storage.sql;
    if (batch.failedTurnId !== null) {
      sql.exec(
        `INSERT INTO subscription_idle_wake_turns (turn_id, subscription_id)
          SELECT ?1, subscription_id FROM subscription_idle_wake_turns WHERE turn_id = ?2
          ON CONFLICT (turn_id) DO NOTHING`,
        turnId,
        batch.failedTurnId,
      );
      sql.exec("DELETE FROM subscription_turns WHERE turn_id = ?", batch.failedTurnId);
    }
    sql.exec("UPDATE turns SET prompt = ? WHERE turn_id = ?", batch.prompt, turnId);
    sql.exec(
      "UPDATE subscription_turns SET composed = 1, last_event_id = ? WHERE turn_id = ?",
      batch.lastEventId,
      turnId,
    );
  }

  private subscriptionRow(subscriptionId: string): SubscriptionRow | null {
    const [row] = this.ctx.storage.sql
      .exec<SubscriptionRow>(`${SUBSCRIPTION_SELECT} WHERE s.subscription_id = ?`, subscriptionId)
      .toArray();
    return row ?? null;
  }

  private presentSubscription(tenantId: string, subscriptionId: string): Subscription {
    const subscription = this.getSubscription(tenantId, subscriptionId);
    if (subscription === null) throw new Error(`subscription ${subscriptionId} vanished while it was read back`);
    return subscription;
  }

  private openSubscriptions(sessionId: string): SubscriptionRow[] {
    return this.ctx.storage.sql
      .exec<SubscriptionRow>(`${SUBSCRIPTION_SELECT} WHERE s.session_id = ? AND st.state != 'Ended'`, sessionId)
      .toArray();
  }

  private deliverIfDue(subscriptionId: string, now: number): string | null {
    const sql = this.ctx.storage.sql;
    const [row] = sql
      .exec<{
        session_id: string;
        host_id: string | null;
        box_id: string;
        principal_id: string;
        prompt: string;
        cursor_event_id: number;
        saved: number;
      }>(
        `SELECT s.session_id, x.host_id, x.box_id, x.principal_id, s.prompt, s.cursor_event_id,
          EXISTS (SELECT 1 FROM subscription_turns AS st WHERE st.subscription_id = s.subscription_id AND st.composed = 1) AS saved
        FROM subscriptions AS s JOIN subscription_actives AS a ON a.subscription_id = s.subscription_id
        LEFT JOIN sessions AS x ON x.session_id = s.session_id
        WHERE s.subscription_id = ? AND NOT EXISTS (SELECT 1 FROM subscription_turns AS st JOIN turns AS t ON t.turn_id = ${CARRIER}
          WHERE st.subscription_id = s.subscription_id AND t.state IN ('Offered', 'Running'))`,
        subscriptionId,
      )
      .toArray();
    if (row === undefined) return null;
    if (
      row.saved === 0 &&
      sql.exec(`${MATCHED_EVENTS} LIMIT 1`, subscriptionId, row.cursor_event_id).toArray().length === 0
    ) {
      return null;
    }
    if (row.host_id === null) throw new Error(`subscription ${subscriptionId} lost its session while it queued a turn`);
    const turn = this.newTurn(row, row.host_id, row.box_id, { prompt: row.prompt }, now);
    sql.exec("INSERT INTO subscription_turns (turn_id, subscription_id) VALUES (?, ?)", turn.turn_id, subscriptionId);
    this.due?.add(row.session_id);
    return turn.turn_id;
  }

  private cancelDelivery(row: SubscriptionRow, now: number): void {
    const sql = this.ctx.storage.sql;
    const waiting = sql
      .exec<{ turn_id: string }>(
        `SELECT st.turn_id FROM subscription_turns AS st JOIN turns AS t ON t.turn_id = st.turn_id
        WHERE st.subscription_id = ? AND t.state = 'Offered' AND t.offer_sent = 0`,
        row.subscription_id,
      )
      .toArray();
    for (const { turn_id } of waiting) {
      sql.exec("DELETE FROM subscription_turns WHERE turn_id = ?", turn_id);
      this.cancelWaiting(
        row.session_id,
        turn_id,
        "Cancelled",
        "the subscription that queued this turn was paused, completed, ended or deleted, so the turn never ran",
        now,
      );
    }
  }

  private pause(row: SubscriptionRow, reason: PauseReason, now: number): void {
    const sql = this.ctx.storage.sql;
    this.cancelDelivery(row, now);
    this.clearState(row.subscription_id);
    durableDb(this.ctx.storage, tenantSchema)
      .delete(tenantSchema.subscriptionSessionFailures)
      .where(eq(tenantSchema.subscriptionSessionFailures.subscriptionId, row.subscription_id))
      .run();
    sql.exec("UPDATE subscriptions SET updated_at = ? WHERE subscription_id = ?", now, row.subscription_id);
    if (reason.kind === "ByRequest") {
      sql.exec(
        "INSERT INTO subscription_requested_pauses (subscription_id, message, paused_at) VALUES (?, ?, ?)",
        row.subscription_id,
        reason.message,
        iso(now),
      );
    }
    if (reason.kind === "DeliveryFailed") {
      sql.exec(
        "INSERT INTO subscription_delivery_failed_pauses (subscription_id, turn_id, paused_at) VALUES (?, ?, ?)",
        row.subscription_id,
        reason.turnId,
        iso(now),
      );
    }
    if (reason.kind === "CreditExhausted") {
      sql.exec(
        "INSERT INTO subscription_credit_exhausted_pauses (subscription_id, turn_id, paused_at) VALUES (?, ?, ?)",
        row.subscription_id,
        reason.turnId,
        iso(now),
      );
    }
    if (reason.kind === "CrewFailing") {
      sql.exec(
        "INSERT INTO subscription_crew_failing_pauses (subscription_id, paused_at) VALUES (?, ?)",
        row.subscription_id,
        iso(now),
      );
    }
    if (reason.kind === "StartsRefused") {
      sql.exec(
        "INSERT INTO subscription_starts_refused_pauses (subscription_id, paused_at) VALUES (?, ?)",
        row.subscription_id,
        iso(now),
      );
    }
    this.appendEvent(
      { event: "SubscriptionPaused", subscriptionId: row.subscription_id, sessionId: row.session_id, reason },
      now,
    );
  }

  private clearState(subscriptionId: string): void {
    for (const table of STATE_TABLES) {
      this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE subscription_id = ?`, subscriptionId);
    }
  }

  private end(row: SubscriptionRow, reason: EndReason, now: number): void {
    this.subscriptionAlarmDirty = true;
    const sql = this.ctx.storage.sql;
    this.cancelDelivery(row, now);
    this.clearState(row.subscription_id);
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.delete(tenantSchema.subscriptionSessionFailures)
      .where(eq(tenantSchema.subscriptionSessionFailures.subscriptionId, row.subscription_id))
      .run();
    db.run(query`DELETE FROM subscription_room_waits WHERE subscription_id = ${row.subscription_id}`);
    db.run(query`DELETE FROM subscription_room_signals WHERE subscription_id = ${row.subscription_id}`);
    db.run(query`DELETE FROM subscription_idle_signals WHERE subscription_id = ${row.subscription_id}`);
    db.run(query`DELETE FROM subscription_idle_wake_turns WHERE subscription_id = ${row.subscription_id}`);
    sql.exec("UPDATE subscriptions SET updated_at = ? WHERE subscription_id = ?", now, row.subscription_id);
    sql.exec(
      "INSERT INTO subscription_ends (subscription_id, reason, ended_at) VALUES (?, ?, ?)",
      row.subscription_id,
      reason,
      iso(now),
    );
    this.appendEvent(
      { event: "SubscriptionEnded", subscriptionId: row.subscription_id, sessionId: row.session_id, reason },
      now,
    );
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const active = db
      .select({ subscriptionId: tenantSchema.subscriptions.subscriptionId })
      .from(tenantSchema.subscriptions)
      .innerJoin(
        tenantSchema.subscriptionActives,
        eq(tenantSchema.subscriptionActives.subscriptionId, tenantSchema.subscriptions.subscriptionId),
      )
      .where(eq(tenantSchema.subscriptions.sessionId, settled.sessionId))
      .all();
    const subscriptionIds = active.map(({ subscriptionId }) => subscriptionId);
    if (settled.kind === "Failed" && settled.reason === "CreditExhausted") {
      for (const subscriptionId of subscriptionIds) this.pauseCreditExhausted(subscriptionId, settled.turnId, now);
    } else if (settled.kind === "Completed" || !settled.advancesStreak) {
      if (subscriptionIds.length > 0) {
        db.delete(tenantSchema.subscriptionSessionFailures)
          .where(inArray(tenantSchema.subscriptionSessionFailures.subscriptionId, subscriptionIds))
          .run();
      }
    } else {
      for (const subscriptionId of subscriptionIds) {
        const previous = db
          .select({
            reason: tenantSchema.subscriptionSessionFailures.reason,
            failureCount: tenantSchema.subscriptionSessionFailures.failureCount,
          })
          .from(tenantSchema.subscriptionSessionFailures)
          .where(eq(tenantSchema.subscriptionSessionFailures.subscriptionId, subscriptionId))
          .get();
        const failureCount = previous?.reason === settled.reason ? previous.failureCount + 1 : 1;
        if (failureCount >= REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
          db.delete(tenantSchema.subscriptionSessionFailures)
            .where(eq(tenantSchema.subscriptionSessionFailures.subscriptionId, subscriptionId))
            .run();
          const row = this.subscriptionRow(subscriptionId);
          if (row !== null && row.state === "Active") {
            this.pause(
              row,
              { kind: "ByRequest", message: nonTransientPauseMessage(settled.reason, settled.turnId, settled.detail) },
              now,
            );
          }
          continue;
        }
        db.insert(tenantSchema.subscriptionSessionFailures)
          .values({ subscriptionId, reason: settled.reason, failureCount, updatedAt: now })
          .onConflictDoUpdate({
            target: tenantSchema.subscriptionSessionFailures.subscriptionId,
            set: { reason: settled.reason, failureCount, updatedAt: now },
          })
          .run();
      }
    }
    this.deliveryEnded(settled, now);
  }

  private deliveryEnded(settled: TurnSettled, now: number): void {
    const sql = this.ctx.storage.sql;
    const carried = sql
      .exec<{ turn_id: string; subscription_id: string; composed: number; last_event_id: number }>(
        `SELECT st.turn_id, st.subscription_id, st.composed, st.last_event_id FROM subscription_turns AS st
        WHERE st.turn_id = ?1 OR st.turn_id IN (SELECT turn_id FROM turn_folds WHERE head_turn_id = ?1) ORDER BY st.turn_id`,
        settled.turnId,
      )
      .toArray();
    for (const delivery of carried) this.deliverySettled(settled, delivery, now);
  }

  private deliverySettled(
    settled: TurnSettled,
    delivery: { turn_id: string; subscription_id: string; composed: number; last_event_id: number },
    now: number,
  ): void {
    const sql = this.ctx.storage.sql;
    const { subscription_id: subscriptionId } = delivery;
    if (settled.kind === "Completed") this.acknowledgeDelivery(subscriptionId, delivery.last_event_id);
    if (settled.kind === "Completed" || delivery.composed === 0) {
      sql.exec("DELETE FROM subscription_turns WHERE turn_id = ?", delivery.turn_id);
    }
    if (
      settled.kind === "Failed" &&
      (settled.reason === "Cancelled" || settled.reason === "CreditExhausted" || capacityFailure(settled.reason))
    ) {
      return;
    }
    sql.exec(
      `UPDATE subscriptions SET delivery_failures_in_a_row = CASE WHEN ?1 THEN delivery_failures_in_a_row + 1 ELSE 0 END,
        updated_at = ?2 WHERE subscription_id = ?3`,
      settled.kind === "Failed" ? 1 : 0,
      now,
      subscriptionId,
    );
    const row = this.subscriptionRow(subscriptionId);
    if (row === null || row.state !== "Active") return;
    if (row.delivery_failures_in_a_row >= DELIVERY_FAILURE_LIMIT) {
      this.pause(row, { kind: "DeliveryFailed", turnId: settled.turnId }, now);
      return;
    }
    this.deliverIfDue(subscriptionId, now);
  }

  private matchCrew(event: NewTenantEvent & { sessionId: string }, now: number): void {
    const sql = this.ctx.storage.sql;
    const crewOf = sql
      .exec<{ subscription_id: string; active: number; listed: number }>(
        `SELECT s.subscription_id,
          EXISTS (SELECT 1 FROM subscription_actives AS a WHERE a.subscription_id = s.subscription_id) AS active,
          EXISTS (SELECT 1 FROM subscription_events AS e WHERE e.subscription_id = s.subscription_id AND e.event = ?2) AS listed
        FROM subscriptions AS s
        WHERE s.session_id != ?1
          AND NOT EXISTS (SELECT 1 FROM subscription_ends AS e WHERE e.subscription_id = s.subscription_id)
          AND (?2 = 'SessionArchived' OR NOT EXISTS (SELECT 1 FROM subscriptions AS own
            JOIN subscription_actives AS oa ON oa.subscription_id = own.subscription_id WHERE own.session_id = ?1))
          AND NOT EXISTS (SELECT 1 FROM subscription_crew_tags AS c WHERE c.subscription_id = s.subscription_id
            AND NOT EXISTS (SELECT 1 FROM session_tags AS t WHERE t.session_id = ?1 AND t.tag = c.tag))`,
        event.sessionId,
        event.event,
      )
      .toArray();
    for (const crew of crewOf) {
      const subscriptionId = crew.subscription_id;
      if (crew.active === 0) continue;
      if (event.event === "TurnCompleted") {
        sql.exec(
          "UPDATE subscriptions SET crew_failures_in_a_row = 0, updated_at = ? WHERE subscription_id = ?",
          now,
          subscriptionId,
        );
      }
      if (event.event === "TurnFailed" && event.reason === "CreditExhausted") {
        this.pauseCreditExhausted(subscriptionId, event.turnId, now);
        continue;
      }
      if (
        ((event.event === "TurnFailed" && !capacityFailure(event.reason)) || event.event === "SessionFailed") &&
        this.countFailure(subscriptionId, "CrewFailing", now)
      ) {
        continue;
      }
      if (crew.listed === 1) this.deliverIfDue(subscriptionId, now);
    }
  }

  private pauseCreditExhausted(subscriptionId: string, turnId: string, now: number): void {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its CreditExhausted pause`);
    this.pause(row, { kind: "CreditExhausted", turnId }, now);
  }

  private countFailure(subscriptionId: string, category: keyof typeof FAILURE_CATEGORIES, now: number): boolean {
    const { column, limit } = FAILURE_CATEGORIES[category];
    const [counted] = this.ctx.storage.sql
      .exec<{ count: number }>(
        `UPDATE subscriptions SET ${column} = ${column} + 1, updated_at = ? WHERE subscription_id = ? RETURNING ${column} AS count`,
        now,
        subscriptionId,
      )
      .toArray();
    if (counted === undefined) throw new Error(`subscription ${subscriptionId} vanished while it counted a failure`);
    if (counted.count < limit) return false;
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its ${category} pause`);
    this.pause(row, { kind: category }, now);
    return true;
  }
}
