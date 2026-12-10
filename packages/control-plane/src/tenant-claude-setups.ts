import type {
  BootImage,
  HostMessage,
  PreparedClaudeSetup,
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
import { seal, unseal } from "./envelope.ts";
import { type HostRecord, hostOf } from "./hosts";
import { newId } from "./id.ts";
import { keyStoreOf } from "./key-store.ts";
import {
  type ImageAvailability,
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
import type { TenantInput } from "./tenant-api.ts";
import { TenantPrebuilds } from "./tenant-prebuilds";
import { type HostReply, sealContext, type TenantHostMessage } from "./tenant-sessions";

type ClaudeSetupDiscard = Extract<HostReply, { type: "ClaudeSetupBoxDiscard" }>;

const BOX_TOKEN_PURPOSE = "tumpel-claude-setup-box-token-v1";
const CLAUDE_SETUP_SELECT = `SELECT claude_setup_id, principal_id, secret_set_id, host_id, box_id, harness, harness_version, endpoint, state,
  phase_due_at, sign_in_url, user_code, reason, detail, expires_at, ended_at, created_at, updated_at, box_memory_mib, box_disk_mib
  FROM claude_setups`;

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
  private claudeSetupRow(claudeSetupId: string): ClaudeSetupRow | null {
    const [row] = this.ctx.storage.sql
      .exec<ClaudeSetupRow>(`${CLAUDE_SETUP_SELECT} WHERE claude_setup_id = ?`, claudeSetupId)
      .toArray();
    return row ?? null;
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
    const [row] = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM secret_credentials WHERE secret_set_id = ? AND provider = ? AND name != ?",
        secretSetId,
        provider,
        member,
      )
      .toArray();
    return row?.name ?? null;
  }

  protected async startClaudeSetup(
    tenantId: string,
    input: TenantInput<"startClaudeSetup">["input"],
    now: number,
  ): Promise<ClaudeSetupStarted> {
    const sql = this.ctx.storage.sql;
    const [set] = sql.exec("SELECT 1 FROM secret_sets WHERE secret_set_id = ?", input.secretSetId).toArray();
    if (set === undefined) return { kind: "NoSecretSet" };
    const other = this.otherCredential(input.secretSetId, input.harness);
    if (other !== null) return { kind: "OtherCredential", name: other };
    const inputs = await this.setupPlacementInputs(tenantId, input.harness, input.harnessVersion, now);
    if (inputs.kind === "ReleaseUnreadable") return inputs;
    const placement = this.placeSetupBox(tenantId, inputs);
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
    sql.exec(
      `INSERT INTO claude_setups (claude_setup_id, principal_id, secret_set_id, host_id, box_id, harness, harness_version, endpoint, state, phase_due_at, created_at, updated_at, box_memory_mib, box_disk_mib)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Starting', ?, ?, ?, ?, ?)`,
      claudeSetupId,
      input.principalId,
      input.secretSetId,
      placement.host.hostId,
      newId(),
      input.harness,
      input.harnessVersion,
      input.endpoint,
      dueAt,
      now,
      now,
      placement.box.boxMemoryMib,
      placement.box.boxDiskMib,
    );
    if (placement.evict.length > 0)
      sql.exec("INSERT INTO claude_setup_waits (claude_setup_id) VALUES (?)", claudeSetupId);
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

  private placeSetupBox(tenantId: string, { image, hosts }: SetupPlacementInputs): Placement {
    return placeSession(hosts, this.listHostUsage(tenantId), image, setupBox, this.heldBoxes());
  }

  private claimsWait({ claude_setup_id, host_id, box_id }: ClaudeSetupRow): boolean {
    const { rowsWritten } = this.ctx.storage.sql.exec(
      `DELETE FROM claude_setup_waits WHERE claude_setup_id = ?1 AND claude_setup_id IN (
        SELECT claude_setup_id FROM claude_setups WHERE host_id = ?2 AND box_id = ?3 AND state = 'Starting')`,
      claude_setup_id,
      host_id,
      box_id,
    );
    return rowsWritten > 0;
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
    if (onShort === "Wait" || this.stoppingOn(hostId)) return;
    const inputs = await this.setupPlacementInputs(tenantId, row.harness, row.harness_version, now);
    const placement = inputs.kind === "ReleaseUnreadable" ? inputs : this.placeSetupBox(tenantId, inputs);
    if (!this.claimsWait(row)) return;
    if (placement.kind === "Placed") {
      const moved = {
        ...row,
        host_id: placement.host.hostId,
        box_memory_mib: placement.box.boxMemoryMib,
        box_disk_mib: placement.box.boxDiskMib,
      };
      this.ctx.storage.sql.exec(
        "UPDATE claude_setups SET host_id = ?, box_memory_mib = ?, box_disk_mib = ?, updated_at = ? WHERE claude_setup_id = ?",
        moved.host_id,
        moved.box_memory_mib,
        moved.box_disk_mib,
        now,
        moved.claude_setup_id,
      );
      if (placement.evict.length === 0) return this.offerSetupBox(moved);
      this.ctx.storage.sql.exec("INSERT INTO claude_setup_waits (claude_setup_id) VALUES (?)", moved.claude_setup_id);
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
    const rows = this.ctx.storage.sql
      .exec<ClaudeSetupRow>(
        `${CLAUDE_SETUP_SELECT} WHERE host_id = ? AND state = 'Starting' AND (box_memory_mib != ? OR box_disk_mib != ?)`,
        hostId,
        SETUP_BOX.boxMemoryMib,
        SETUP_BOX.boxDiskMib,
      )
      .toArray();
    for (const row of rows) {
      const detail = `host ${hostId} reconnected on channel ${channelProtocol}, which cannot carry the setup's box of ${row.box_memory_mib} MiB of memory and ${row.box_disk_mib} MiB of disk it was placed with; start the setup again`;
      await this.discardClaudeSetupBox(row, await this.failClaudeSetup(row, "NoHostOnline", detail, now, true));
    }
  }

  private waitingSetup(hostId: string): ClaudeSetupRow | undefined {
    const [row] = this.ctx.storage.sql
      .exec<ClaudeSetupRow>(
        `${CLAUDE_SETUP_SELECT} WHERE host_id = ? AND state = 'Starting'
          AND claude_setup_id IN (SELECT claude_setup_id FROM claude_setup_waits) ORDER BY created_at LIMIT 1`,
        hostId,
      )
      .toArray();
    return row;
  }

  protected async getClaudeSetup(tenantId: string, claudeSetupId: string, now: number): Promise<ClaudeSetup | null> {
    const row = await this.currentClaudeSetupRow(claudeSetupId, now);
    return row === null ? null : toClaudeSetup(tenantId, row);
  }

  private runningClaudeSetupRow(secretSetId: string): ClaudeSetupRow | null {
    const [row] = this.ctx.storage.sql
      .exec<ClaudeSetupRow>(
        `${CLAUDE_SETUP_SELECT} WHERE secret_set_id = ? AND state IN ('Starting', 'AwaitingCode', 'Minting')`,
        secretSetId,
      )
      .toArray();
    return row ?? null;
  }

  protected async listClaudeSetups(tenantId: string, secretSetId: string, now: number): Promise<ClaudeSetup[]> {
    const running = this.runningClaudeSetupRow(secretSetId);
    if (running === null) return [];
    if (!overdue(running, now)) return [toClaudeSetup(tenantId, running)];
    await this.discardClaudeSetupBox(running, await this.stepClaudeSetup(running, { kind: "Deadline" }, now));
    return [];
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
    const moved = this.ctx.storage.sql.exec(
      "UPDATE claude_setups SET state = ?, sealed_code = ?, phase_due_at = ?, updated_at = ? WHERE claude_setup_id = ? AND state = 'AwaitingCode'",
      step.state,
      sealed,
      dueAt,
      now,
      claudeSetupId,
    ).rowsWritten;
    if (moved === 0) return { kind: "NotWaiting", detail: `Claude setup ${claudeSetupId} already took a code` };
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
    const sql = this.ctx.storage.sql;
    const written = this.ctx.storage.transactionSync((): TokenWritten => {
      const [set] = sql.exec("SELECT 1 FROM secret_sets WHERE secret_set_id = ?", secretSetId).toArray();
      if (set === undefined) {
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
      const completed = sql.exec(
        `UPDATE claude_setups SET state = 'Completed', expires_at = ?, sealed_code = NULL, ended_at = ?, updated_at = ?
        WHERE claude_setup_id = ? AND state = ?`,
        expiresAt,
        now,
        now,
        claudeSetupId,
        state,
      ).rowsWritten;
      if (completed === 0) {
        return {
          kind: "NotWaiting",
          detail: `Claude setup ${claudeSetupId} ended while its token was sealed and takes no token`,
        };
      }
      const revision = this.replaceCredentialMember(
        secretSetId,
        { kind, name: member, provider },
        sealed,
        expiresAt,
        now,
      );
      if (harness === "Antigravity")
        sql.exec(
          `INSERT INTO antigravity_credential_owners (secret_set_id, principal_id, member_updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (secret_set_id) DO UPDATE SET principal_id = excluded.principal_id, member_updated_at = excluded.member_updated_at`,
          secretSetId,
          row.principal_id,
          revision,
        );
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
    const rows = this.ctx.storage.sql
      .exec<ClaudeSetupRow>(
        `${CLAUDE_SETUP_SELECT} WHERE host_id = ? AND state IN ('AwaitingCode', 'Minting')
          AND claude_setup_id NOT IN (SELECT value FROM json_each(?))`,
        hostId,
        JSON.stringify(held),
      )
      .toArray();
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
    const sql = this.ctx.storage.sql;
    const failed = sql.exec(
      `UPDATE claude_setups SET state = 'Failed', reason = ?, detail = ?, sealed_code = NULL, ended_at = ?, updated_at = ?
        WHERE claude_setup_id = ? AND state IN ('Starting', 'AwaitingCode', 'Minting')`,
      reason,
      detail,
      now,
      now,
      row.claude_setup_id,
    ).rowsWritten;
    if (failed === 0) return false;
    sql.exec("DELETE FROM claude_setup_waits WHERE claude_setup_id = ?", row.claude_setup_id);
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
    this.ctx.storage.sql.exec(
      "UPDATE claude_setups SET state = ?, sign_in_url = ?, user_code = ?, phase_due_at = ?, updated_at = ? WHERE claude_setup_id = ? AND state = 'Starting'",
      step.state,
      event.signInUrl,
      event.userCode,
      dueAt,
      now,
      row.claude_setup_id,
    );
    return null;
  }

  protected override async hostMessage(
    tenantId: string,
    hostId: string,
    message: TenantHostMessage,
  ): Promise<HostReply | null> {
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
      return `the current release carries no ${row.harness} ${row.harness_version} guest image for ${host.architecture}, the architecture of host ${host.name} (${hostId}); pin a harness version the current release carries, then start the Claude setup again`;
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

  protected async prepareClaudeSetup(
    tenantId: string,
    stored: StoredClaudeSetupOffer | StoredClaudeSetupCode,
    hostId: string,
    antigravityEligible: boolean,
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
    if (row.harness === "Antigravity" && !antigravityEligible) {
      const detail = `host ${hostId} cannot run Antigravity on its current connection; update the supervisor and start a new sign-in`;
      await this.failClaudeSetup(row, "NoHostOnline", detail, now, false);
      return withdrawn;
    }
    if (stored.type === "ClaudeSetupBoxCode") {
      const [sealed] = this.ctx.storage.sql
        .exec<{ sealed_code: string | null }>(
          "SELECT sealed_code FROM claude_setups WHERE claude_setup_id = ?",
          row.claude_setup_id,
        )
        .toArray();
      if (sealed?.sealed_code == null) return withdrawn;
      const code = await unseal(await this.dataKey(), sealed.sealed_code, codeContext(row.claude_setup_id));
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
