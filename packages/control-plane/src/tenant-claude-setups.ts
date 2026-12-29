import { and, asc, eq, inArray, ne, not, or } from "drizzle-orm";
import type {
  BootImage,
  HostMessage,
  PreparedClaudeSetup,
  SpokenMessage,
  StoredClaudeSetupCode,
  StoredClaudeSetupOffer,
} from "./channel/protocol.ts";
import { SIZED_SETUP_CHANNEL_PROTOCOL } from "./channel/protocol.ts";
import {
  advance,
  boxOf,
  type ClaudeSetup,
  type ClaudeSetupEvent,
  type ClaudeSetupFailureReason,
  type ClaudeSetupHarness,
  type ClaudeSetupRow,
  harnessOf,
  overdue,
  SETUP_BOX,
  SETUP_CREDENTIALS,
  setupBox,
  setupOffer,
  stateOf,
  TOKEN_LIFETIME_MS,
  toClaudeSetup,
} from "./claude-setup.ts";
import { base64Url, sameSecret } from "./crypto";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { seal, unseal } from "./envelope.ts";
import { type HostRecord, hostOf } from "./hosts";
import { newId } from "./id.ts";
import { keyStoreOf } from "./key-store.ts";
import { orderedBy, PAGE_LIMIT, pageItems, TIMESTAMP_ORDER, textMatches } from "./paging.ts";
import {
  type ImageAvailability,
  keepsPausedWait,
  memoryAction,
  type Placement,
  placeSession,
  shortDetail,
  shortOf,
  type Unplaceable,
} from "./placement";
import { signerOf } from "./presign";
import { bootFor, bootImage, readRelease } from "./releases";
import { why } from "./sessions.ts";
import { settingsOf } from "./settings";
import type { TenantInput, TenantResult, Unprocessed } from "./tenant-api.ts";
import { TenantPrebuilds } from "./tenant-prebuilds.ts";
import { type HostReply, sealContext, type TenantHostMessage } from "./tenant-sessions";

type ClaudeSetupDiscard = Extract<HostReply, { type: "ClaudeSetupBoxDiscard" }>;

const BOX_TOKEN_PURPOSE = "tumpel-claude-setup-box-token-v1";
const { claudeSetups, claudeSetupWaits, secretCredentials, secretSets } = tenantSchema;
const LIVE_STATES = ["Starting", "AwaitingCode", "Minting"];
const CLAUDE_SETUP_COLUMNS = {
  claude_setup_id: claudeSetups.claudeSetupId,
  principal_id: claudeSetups.principalId,
  secret_set_id: claudeSetups.secretSetId,
  host_id: claudeSetups.hostId,
  box_id: claudeSetups.boxId,
  harness: claudeSetups.harness,
  harness_version: claudeSetups.harnessVersion,
  endpoint: claudeSetups.endpoint,
  state: claudeSetups.state,
  phase_due_at: claudeSetups.phaseDueAt,
  sign_in_url: claudeSetups.signInUrl,
  user_code: claudeSetups.userCode,
  reason: claudeSetups.reason,
  detail: claudeSetups.detail,
  expires_at: claudeSetups.expiresAt,
  ended_at: claudeSetups.endedAt,
  created_at: claudeSetups.createdAt,
  updated_at: claudeSetups.updatedAt,
  box_memory_mib: claudeSetups.boxMemoryMib,
  box_disk_mib: claudeSetups.boxDiskMib,
};

export interface NewClaudeSetup {
  principalId: string;
  secretSetId: string;
  harness: ClaudeSetupHarness;
  harnessVersion: string;
  hosts: HostRecord[];
  endpoint: string;
}

export type ClaudeSetupStarted =
  | { kind: "Started"; setup: ClaudeSetup }
  | { kind: "Unplaced"; hosts: Unplaceable[] }
  | { kind: "ReleaseUnreadable"; detail: string }
  | { kind: "NoSecretSet" }
  | { kind: "OtherCredential"; name: string };

export type ClaudeSetupCoded =
  | { kind: "Coded"; setup: ClaudeSetup }
  | { kind: "NotFound" }
  | { kind: "NotWaiting"; detail: string };

export type ClaudeSetupStored =
  | { kind: "Stored" }
  | { kind: "NotFound" }
  | { kind: "Refused" }
  | { kind: "NotWaiting"; detail: string }
  | { kind: "NotStored"; detail: string };

type TokenWritten =
  | { kind: "Written" }
  | { kind: "NotStored"; detail: string }
  | { kind: "NotWaiting"; detail: string };

type ClaudeSetupHostMessage = Extract<HostMessage, { type: "ClaudeSetupBoxUrl" | "ClaudeSetupBoxFailed" }>;

const isClaudeSetupMessage = (message: HostMessage): message is ClaudeSetupHostMessage =>
  message.type === "ClaudeSetupBoxUrl" || message.type === "ClaudeSetupBoxFailed";

const codeContext = (claudeSetupId: string): string => `claude-setup/${claudeSetupId}/code`;

type SetupPlacementInputs = { kind: "Read"; image: ImageAvailability; hosts: HostRecord[] };

export abstract class TenantClaudeSetups extends TenantPrebuilds {
  private setupDb(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  private selectClaudeSetups() {
    return this.setupDb().select(CLAUDE_SETUP_COLUMNS).from(claudeSetups);
  }

  private claudeSetupRow(claudeSetupId: string): ClaudeSetupRow | null {
    return this.selectClaudeSetups().where(eq(claudeSetups.claudeSetupId, claudeSetupId)).get() ?? null;
  }

  private secretSetExists(secretSetId: string): boolean {
    return (
      this.setupDb()
        .select({ secretSetId: secretSets.secretSetId })
        .from(secretSets)
        .where(eq(secretSets.secretSetId, secretSetId))
        .get() !== undefined
    );
  }

  private holdClaudeSetupWait(claudeSetupId: string): void {
    this.setupDb().insert(claudeSetupWaits).values({ claudeSetupId }).run();
  }

  private async currentClaudeSetupRow(claudeSetupId: string, now: number): Promise<ClaudeSetupRow | null> {
    const row = this.claudeSetupRow(claudeSetupId);
    if (row === null || !overdue(row, now)) return row;
    await this.discardClaudeSetupBox(row, await this.stepClaudeSetup(row, { kind: "Deadline" }, now));
    return this.claudeSetupRow(claudeSetupId);
  }

  private presentClaudeSetup(tenantId: string, claudeSetupId: string): ClaudeSetup {
    const row = this.claudeSetupRow(claudeSetupId);
    if (row === null) throw new Error(`Claude setup ${claudeSetupId} vanished while it was read back`);
    return toClaudeSetup(tenantId, row);
  }

  private async boxToken(tenantId: string, claudeSetupId: string): Promise<string> {
    const key = await keyStoreOf(this.env).signingKey(BOX_TOKEN_PURPOSE);
    const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${tenantId}/${claudeSetupId}`));
    return base64Url(new Uint8Array(signed));
  }

  private otherCredential(secretSetId: string, harness: ClaudeSetupHarness): string | null {
    const { provider, member } = SETUP_CREDENTIALS[harness];
    const row = this.setupDb()
      .select({ name: secretCredentials.name })
      .from(secretCredentials)
      .where(
        and(
          eq(secretCredentials.secretSetId, secretSetId),
          eq(secretCredentials.provider, provider),
          ne(secretCredentials.name, member),
        ),
      )
      .get();
    return row?.name ?? null;
  }

  protected async startClaudeSetup(tenantId: string, input: NewClaudeSetup, now: number): Promise<ClaudeSetupStarted> {
    if (!this.secretSetExists(input.secretSetId)) return { kind: "NoSecretSet" };
    const other = this.otherCredential(input.secretSetId, input.harness);
    if (other !== null) return { kind: "OtherCredential", name: other };
    const inputs = await this.setupPlacementInputs(tenantId, input.harness, input.harnessVersion, now);
    if (inputs.kind === "ReleaseUnreadable") return inputs;
    const placement = this.placeSetupBox(tenantId, inputs, now);
    if (placement.kind === "Refused") return { kind: "Unplaced", hosts: placement.hosts };
    const settings = settingsOf(this.env);
    const claudeSetupId = newId();
    const dueAt = now + settings.claudeSetupUrlBudgetSeconds * 1000;
    const running = this.runningClaudeSetupRow(input.secretSetId);
    const superseded =
      running !== null &&
      this.markClaudeSetupFailed(
        running,
        "Superseded",
        `Claude setup ${claudeSetupId} of secret set ${input.secretSetId} started, and a secret set runs one setup at a time; follow Claude setup ${claudeSetupId}`,
        now,
      );
    this.setupDb()
      .insert(claudeSetups)
      .values({
        claudeSetupId,
        principalId: input.principalId,
        secretSetId: input.secretSetId,
        hostId: placement.host.hostId,
        boxId: newId(),
        harness: input.harness,
        harnessVersion: input.harnessVersion,
        endpoint: input.endpoint,
        state: "Starting",
        phaseDueAt: dueAt,
        createdAt: now,
        updatedAt: now,
        boxMemoryMib: placement.box.boxMemoryMib,
        boxDiskMib: placement.box.boxDiskMib,
      })
      .run();
    if (placement.evict.length > 0) this.holdClaudeSetupWait(claudeSetupId);
    const row = this.claudeSetupRow(claudeSetupId);
    if (row === null) throw new Error(`Claude setup ${claudeSetupId} was created and then not found`);
    if (running !== null && superseded) {
      await this.discardClaudeSetupBox(running, await this.endFailedClaudeSetup(running, true));
    }
    if (placement.evict.length > 0) await this.evictBoxes(tenantId, placement.evict, now);
    else await this.offerSetupBox(row);
    return { kind: "Started", setup: toClaudeSetup(tenantId, row) };
  }

  private async setupPlacementInputs(
    tenantId: string,
    harness: string,
    harnessVersion: string,
    now: number,
  ): Promise<SetupPlacementInputs | { kind: "ReleaseUnreadable"; detail: string }> {
    const image = await this.imageAvailability(harness, harnessVersion, now);
    if (image.kind === "ReleaseUnreadable") return image;
    return { kind: "Read", image: image.image, hosts: await this.hostRecords(tenantId, harness) };
  }

  private placeSetupBox(tenantId: string, { image, hosts }: SetupPlacementInputs, _now: number): Placement {
    return placeSession(hosts, this.listHostUsage(tenantId), image, setupBox, this.heldBoxes());
  }

  private claimsWait({ claude_setup_id, host_id, box_id }: ClaudeSetupRow): boolean {
    const db = this.setupDb();
    const claimed = db
      .delete(claudeSetupWaits)
      .where(
        and(
          eq(claudeSetupWaits.claudeSetupId, claude_setup_id),
          inArray(
            claudeSetupWaits.claudeSetupId,
            db
              .select({ claudeSetupId: claudeSetups.claudeSetupId })
              .from(claudeSetups)
              .where(
                and(
                  eq(claudeSetups.hostId, host_id),
                  eq(claudeSetups.boxId, box_id),
                  eq(claudeSetups.state, "Starting"),
                ),
              ),
          ),
        ),
      )
      .returning({ claudeSetupId: claudeSetupWaits.claudeSetupId })
      .all();
    return claimed.length > 0;
  }

  private async offerSetupBox(row: ClaudeSetupRow): Promise<void> {
    const offer: StoredClaudeSetupOffer = {
      type: "ClaudeSetupBoxOffer",
      claudeSetupId: row.claude_setup_id,
      boxId: row.box_id,
    };
    await this.host(row.host_id).send(offer);
  }

  protected async offerRoomedSetup(tenantId: string, hostId: string, onShort: "Wait" | "Fail"): Promise<void> {
    if (this.waitingSetup(hostId) === undefined) return;
    const host = await this.hostEntry(tenantId, hostId);
    const row = this.waitingSetup(hostId);
    if (row === undefined) return;
    const usage = this.listHostUsage(tenantId).find((each) => each.hostId === hostId);
    if (usage === undefined) return;
    const now = Date.now();
    const box = boxOf(row);
    const short = shortOf(usage, host, box);
    if (short === null) {
      if (this.claimsWait(row)) await this.offerSetupBox(row);
      return;
    }
    if (onShort === "Wait" || this.stoppingOn(hostId) || keepsPausedWait(host, usage, box)) return;
    const inputs = await this.setupPlacementInputs(tenantId, row.harness, row.harness_version, now);
    const placement = inputs.kind === "ReleaseUnreadable" ? inputs : this.placeSetupBox(tenantId, inputs, now);
    if (!this.claimsWait(row)) return;
    if (placement.kind === "Placed") {
      const moved = {
        ...row,
        host_id: placement.host.hostId,
        box_memory_mib: placement.box.boxMemoryMib,
        box_disk_mib: placement.box.boxDiskMib,
      };
      this.setupDb()
        .update(claudeSetups)
        .set({
          hostId: moved.host_id,
          boxMemoryMib: moved.box_memory_mib,
          boxDiskMib: moved.box_disk_mib,
          updatedAt: now,
        })
        .where(eq(claudeSetups.claudeSetupId, moved.claude_setup_id))
        .run();
      if (placement.evict.length === 0) return this.offerSetupBox(moved);
      this.holdClaudeSetupWait(moved.claude_setup_id);
      return this.evictBoxes(tenantId, placement.evict, now);
    }
    const unplaced =
      placement.kind === "ReleaseUnreadable"
        ? `the published release is unreadable: ${placement.detail}`
        : `no host of your tenant can take it: ${placement.hosts.map(why).join(", ")}`;
    const stillShort = shortDetail(host, usage, box, short, "the setup");
    const retry = "start the setup again";
    const action = short === "Memory" ? memoryAction([usage], "Setup", retry) : retry;
    await this.failClaudeSetup(row, "NoHostOnline", `${stillShort}, and ${unplaced}; ${action}`, now, false);
  }

  protected async failUncarriedSetups(hostId: string, channelProtocol: number, now: number): Promise<void> {
    if (channelProtocol >= SIZED_SETUP_CHANNEL_PROTOCOL) return;
    const rows = this.selectClaudeSetups()
      .where(
        and(
          eq(claudeSetups.hostId, hostId),
          eq(claudeSetups.state, "Starting"),
          or(ne(claudeSetups.boxMemoryMib, SETUP_BOX.boxMemoryMib), ne(claudeSetups.boxDiskMib, SETUP_BOX.boxDiskMib)),
        ),
      )
      .all();
    for (const row of rows) {
      const detail = `host ${hostId} reconnected on channel ${channelProtocol}, which cannot carry the setup's box of ${row.box_memory_mib} MiB of memory and ${row.box_disk_mib} MiB of disk it was placed with; start the setup again`;
      await this.discardClaudeSetupBox(row, await this.failClaudeSetup(row, "NoHostOnline", detail, now, true));
    }
  }

  private waitingSetup(hostId: string): ClaudeSetupRow | undefined {
    return this.selectClaudeSetups()
      .where(
        and(
          eq(claudeSetups.hostId, hostId),
          eq(claudeSetups.state, "Starting"),
          inArray(
            claudeSetups.claudeSetupId,
            this.setupDb().select({ claudeSetupId: claudeSetupWaits.claudeSetupId }).from(claudeSetupWaits),
          ),
        ),
      )
      .orderBy(asc(claudeSetups.createdAt))
      .limit(1)
      .get();
  }

  protected async getClaudeSetup(tenantId: string, claudeSetupId: string, now: number): Promise<ClaudeSetup | null> {
    const row = await this.currentClaudeSetupRow(claudeSetupId, now);
    return row === null ? null : toClaudeSetup(tenantId, row);
  }

  private runningClaudeSetupRow(secretSetId: string): ClaudeSetupRow | null {
    return (
      this.selectClaudeSetups()
        .where(and(eq(claudeSetups.secretSetId, secretSetId), inArray(claudeSetups.state, LIVE_STATES)))
        .get() ?? null
    );
  }

  private async runningClaudeSetups(tenantId: string, secretSetId: string, now: number): Promise<ClaudeSetup[]> {
    const running = this.runningClaudeSetupRow(secretSetId);
    if (running === null) return [];
    if (!overdue(running, now)) return [toClaudeSetup(tenantId, running)];
    await this.discardClaudeSetupBox(running, await this.stepClaudeSetup(running, { kind: "Deadline" }, now));
    return [];
  }

  protected async listClaudeSetups({
    tenantId,
    secretSetId,
    now,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    harness,
  }: TenantInput<"listClaudeSetups">): Promise<TenantResult<"listClaudeSetups">> {
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const setups = (await this.runningClaudeSetups(tenantId, secretSetId, now)).filter(
      (setup) => (harness === undefined || setup.harness === harness) && textMatches(search, setup.harnessVersion),
    );
    const { items, nextCursor } = pageItems(setups, { order, limit, after }, (setup) => ({
      id: setup.claudeSetupId,
      key: setup[field],
    }));
    return { setups: items, nextCursor };
  }

  protected async submitClaudeSetupCode(
    tenantId: string,
    claudeSetupId: string,
    code: string,
    now: number,
  ): Promise<ClaudeSetupCoded> {
    const row = await this.currentClaudeSetupRow(claudeSetupId, now);
    if (row === null) return { kind: "NotFound" };
    const step = advance(claudeSetupId, harnessOf(row), stateOf(row), { kind: "Code" }, settingsOf(this.env));
    if (step.kind === "Refuse") return { kind: "NotWaiting", detail: step.detail };
    if (step.kind !== "Advance") return { kind: "NotWaiting", detail: `Claude setup ${claudeSetupId} takes no code` };
    const sealed = await seal(await this.dataKey(), code, codeContext(claudeSetupId));
    const dueAt = now + step.dueInSeconds * 1000;
    const moved = this.setupDb()
      .update(claudeSetups)
      .set({ state: step.state, sealedCode: sealed, phaseDueAt: dueAt, updatedAt: now })
      .where(and(eq(claudeSetups.claudeSetupId, claudeSetupId), eq(claudeSetups.state, "AwaitingCode")))
      .returning({ claudeSetupId: claudeSetups.claudeSetupId })
      .all();
    if (moved.length === 0) return { kind: "NotWaiting", detail: `Claude setup ${claudeSetupId} already took a code` };
    const stored: StoredClaudeSetupCode = { type: "ClaudeSetupBoxCode", claudeSetupId, boxId: row.box_id };
    await this.host(row.host_id).send(stored);
    return { kind: "Coded", setup: this.presentClaudeSetup(tenantId, claudeSetupId) };
  }

  protected async writeClaudeSetupToken(
    tenantId: string,
    claudeSetupId: string,
    credential: string,
    token: string,
    tokenExpiresAt: string | undefined,
    now: number,
  ): Promise<ClaudeSetupStored> {
    if (this.claudeSetupRow(claudeSetupId) === null) return { kind: "NotFound" };
    if (!sameSecret(credential, await this.boxToken(tenantId, claudeSetupId))) return { kind: "Refused" };
    const row = await this.currentClaudeSetupRow(claudeSetupId, now);
    if (row === null) return { kind: "NotFound" };
    const harness = harnessOf(row);
    const step = advance(claudeSetupId, harness, stateOf(row), { kind: "Stored" }, settingsOf(this.env));
    if (step.kind !== "Complete") {
      return {
        kind: "NotWaiting",
        detail:
          step.kind === "Refuse" ? step.detail : `Claude setup ${claudeSetupId} is ${row.state} and takes no token`,
      };
    }
    const { secret_set_id: secretSetId, state } = row;
    const { member, provider, kind } = SETUP_CREDENTIALS[harness];
    if (harness === "Codex" && tokenExpiresAt === undefined) {
      const detail = `the box of Claude setup ${claudeSetupId} sent the Codex token without expiresAt; the token was discarded with the box. Update the host's supervisor, then start the Codex sign-in again`;
      await this.failClaudeSetup(row, "TokenNotStored", detail, now, false);
      return { kind: "NotStored", detail };
    }
    const sealed = await seal(await this.dataKey(), token, sealContext(secretSetId, member));
    const expiresAt =
      harness === "Codex" && tokenExpiresAt !== undefined
        ? new Date(tokenExpiresAt).toISOString()
        : new Date(now + TOKEN_LIFETIME_MS).toISOString();
    const written = this.records.transaction((): TokenWritten => {
      if (!this.secretSetExists(secretSetId)) {
        return {
          kind: "NotStored",
          detail: `secret set ${secretSetId} was deleted while Claude setup ${claudeSetupId} ran`,
        };
      }
      const other = this.otherCredential(secretSetId, harness);
      if (other !== null) {
        return {
          kind: "NotStored",
          detail: `secret set ${secretSetId} took the ${provider} credential ${other} while Claude setup ${claudeSetupId} ran`,
        };
      }
      const completed = this.setupDb()
        .update(claudeSetups)
        .set({ state: "Completed", expiresAt, sealedCode: null, endedAt: now, updatedAt: now })
        .where(and(eq(claudeSetups.claudeSetupId, claudeSetupId), eq(claudeSetups.state, state)))
        .returning({ claudeSetupId: claudeSetups.claudeSetupId })
        .all();
      if (completed.length === 0) {
        return {
          kind: "NotWaiting",
          detail: `Claude setup ${claudeSetupId} ended while its token was sealed and takes no token`,
        };
      }
      this.replaceCredentialMember(secretSetId, { kind, name: member, provider }, sealed, expiresAt, now);
      return { kind: "Written" };
    });
    if (written.kind === "NotWaiting") return written;
    if (written.kind === "NotStored") {
      const detail = `${written.detail}; the minted token was discarded with the box. Fix the secret set, then start the ${SETUP_CREDENTIALS[harness].name} setup again`;
      await this.failClaudeSetup(row, "TokenNotStored", detail, now, false);
      return { kind: "NotStored", detail };
    }
    return { kind: "Stored" };
  }

  protected async failUnheldClaudeSetups(hostId: string, held: readonly string[], now: number): Promise<void> {
    const rows = this.selectClaudeSetups()
      .where(
        and(
          eq(claudeSetups.hostId, hostId),
          inArray(claudeSetups.state, ["AwaitingCode", "Minting"]),
          not(inJsonList(claudeSetups.claudeSetupId, held)),
        ),
      )
      .all();
    const detail = `host ${hostId} reported the boxes it holds and the setup's box was not among them; start the setup again`;
    for (const row of rows)
      await this.discardClaudeSetupBox(row, await this.failClaudeSetup(row, "NoHostOnline", detail, now, true));
  }

  private async failClaudeSetup(
    row: ClaudeSetupRow,
    reason: ClaudeSetupFailureReason,
    detail: string,
    now: number,
    discard: boolean,
  ): Promise<ClaudeSetupDiscard | null> {
    if (!this.markClaudeSetupFailed(row, reason, detail, now)) return null;
    return this.endFailedClaudeSetup(row, discard);
  }

  private markClaudeSetupFailed(
    row: ClaudeSetupRow,
    reason: ClaudeSetupFailureReason,
    detail: string,
    now: number,
  ): boolean {
    const db = this.setupDb();
    const failed = db
      .update(claudeSetups)
      .set({ state: "Failed", reason, detail, sealedCode: null, endedAt: now, updatedAt: now })
      .where(and(eq(claudeSetups.claudeSetupId, row.claude_setup_id), inArray(claudeSetups.state, LIVE_STATES)))
      .returning({ claudeSetupId: claudeSetups.claudeSetupId })
      .all();
    if (failed.length === 0) return false;
    db.delete(claudeSetupWaits).where(eq(claudeSetupWaits.claudeSetupId, row.claude_setup_id)).run();
    return true;
  }

  private async endFailedClaudeSetup(row: ClaudeSetupRow, discard: boolean): Promise<ClaudeSetupDiscard | null> {
    if (!discard) return null;
    return { type: "ClaudeSetupBoxDiscard", claudeSetupId: row.claude_setup_id, boxId: row.box_id };
  }

  private async discardClaudeSetupBox(row: ClaudeSetupRow, discard: ClaudeSetupDiscard | null): Promise<void> {
    if (discard !== null) await this.host(row.host_id).send(discard);
  }

  private async stepClaudeSetup(
    row: ClaudeSetupRow,
    input: ClaudeSetupEvent,
    now: number,
  ): Promise<ClaudeSetupDiscard | null> {
    const event: ClaudeSetupEvent = overdue(row, now) ? { kind: "Deadline" } : input;
    const step = advance(row.claude_setup_id, harnessOf(row), stateOf(row), event, settingsOf(this.env));
    if (step.kind === "Fail") {
      return this.failClaudeSetup(row, step.reason, step.detail, now, event.kind !== "BoxFailed");
    }
    if (step.kind !== "Advance" || event.kind !== "Url") return null;
    const dueAt = now + step.dueInSeconds * 1000;
    this.setupDb()
      .update(claudeSetups)
      .set({
        state: step.state,
        signInUrl: event.signInUrl,
        userCode: event.userCode,
        phaseDueAt: dueAt,
        updatedAt: now,
      })
      .where(and(eq(claudeSetups.claudeSetupId, row.claude_setup_id), eq(claudeSetups.state, "Starting")))
      .run();
    return null;
  }

  protected override async hostMessage(
    tenantId: string,
    hostId: string,
    message: TenantHostMessage,
  ): Promise<HostReply | Unprocessed | null> {
    if (!isClaudeSetupMessage(message)) return super.hostMessage(tenantId, hostId, message);
    const row = this.claudeSetupRow(message.claudeSetupId);
    if (row === null || row.host_id !== hostId) {
      return {
        type: "Refused",
        reason: `host ${hostId} sent ${message.type} for Claude setup ${message.claudeSetupId}, which tenant ${tenantId} did not offer it`,
      };
    }
    const event: ClaudeSetupEvent =
      message.type === "ClaudeSetupBoxUrl"
        ? { kind: "Url", signInUrl: message.signInUrl, userCode: message.userCode ?? null }
        : { kind: "BoxFailed", reason: message.reason, detail: message.detail };
    return this.stepClaudeSetup(row, event, Date.now());
  }

  private async claudeSetupImage(
    tenantId: string,
    row: ClaudeSetupRow,
    hostId: string,
    now: number,
  ): Promise<BootImage | string> {
    const host = await hostOf(this.env.DB, tenantId, hostId);
    if (host === null)
      throw new Error(
        `Claude setup ${row.claude_setup_id} is offered to host ${hostId}, which tenant ${tenantId} does not list`,
      );
    const release = await readRelease(this.env.RELEASES, now);
    if (release.kind === "Unreadable") {
      return `the published release is unreadable: ${release.detail}; ask the operator to publish a release with the release workflow, then start the Claude setup again`;
    }
    const boot = bootFor(release, row.harness, row.harness_version, host.architecture);
    if (boot === undefined) {
      return `the current release carries no ${row.harness} ${row.harness_version} guest image for ${host.architecture}, the architecture of host ${host.name} (${hostId}); ask the operator to publish a release that carries it, then start the Claude setup again`;
    }
    const signer = signerOf(
      this.env,
      this.env.RELEASES_BUCKET_NAME,
      this.env.RELEASES_ACCESS_KEY_ID,
      this.env.RELEASES_SECRET_ACCESS_KEY,
    );
    const seconds = settingsOf(this.env).claudeSetupUrlBudgetSeconds;
    return bootImage(signer, boot, seconds, seconds, now);
  }

  protected async openSetupOrders(tenantId: string, hostId: string, now: number): Promise<SpokenMessage[]> {
    const waits = this.setupDb().select({ claudeSetupId: claudeSetupWaits.claudeSetupId }).from(claudeSetupWaits);
    const open = this.selectClaudeSetups()
      .where(
        and(
          eq(claudeSetups.hostId, hostId),
          inArray(claudeSetups.state, ["Starting", "Minting"]),
          not(inArray(claudeSetups.claudeSetupId, waits)),
        ),
      )
      .all();
    const orders = open.map(async ({ claude_setup_id: claudeSetupId, box_id: boxId, state }) => {
      const type = state === "Starting" ? "ClaudeSetupBoxOffer" : "ClaudeSetupBoxCode";
      return (await this.prepareClaudeSetup(tenantId, { type, claudeSetupId, boxId }, hostId, now)).message;
    });
    return Promise.all(orders);
  }

  protected override async prepareClaudeSetup(
    tenantId: string,
    stored: StoredClaudeSetupOffer | StoredClaudeSetupCode,
    hostId: string,
    now: number,
  ): Promise<PreparedClaudeSetup> {
    const row = this.claudeSetupRow(stored.claudeSetupId);
    if (row === null || row.host_id !== hostId) {
      throw new Error(
        `host ${hostId} has a ${stored.type} for Claude setup ${stored.claudeSetupId}, which tenant ${tenantId} did not offer it`,
      );
    }
    const withdrawn: PreparedClaudeSetup = {
      kind: "Withdrawn",
      message: { type: "ClaudeSetupBoxDiscard", claudeSetupId: row.claude_setup_id, boxId: row.box_id },
    };
    const live = row.state === "Starting" || row.state === "AwaitingCode" || row.state === "Minting";
    if (!live) return withdrawn;
    if (stored.type === "ClaudeSetupBoxCode") {
      const sealed = this.setupDb()
        .select({ sealedCode: claudeSetups.sealedCode })
        .from(claudeSetups)
        .where(eq(claudeSetups.claudeSetupId, row.claude_setup_id))
        .get();
      if (sealed?.sealedCode == null) return withdrawn;
      const code = await unseal(await this.dataKey(), sealed.sealedCode, codeContext(row.claude_setup_id));
      return {
        kind: "Ready",
        message: {
          type: "ClaudeSetupBoxCode",
          claudeSetupId: row.claude_setup_id,
          boxId: row.box_id,
          code,
          mintBudgetSeconds: settingsOf(this.env).claudeSetupMintBudgetSeconds,
        },
      };
    }
    const image = await this.claudeSetupImage(tenantId, row, hostId, now);
    if (typeof image === "string") {
      await this.failClaudeSetup(row, "SetupUrlMissing", image, now, false);
      return withdrawn;
    }
    const token = await this.boxToken(tenantId, row.claude_setup_id);
    return { kind: "Ready", message: setupOffer(tenantId, row, image, token, settingsOf(this.env)) };
  }
}
