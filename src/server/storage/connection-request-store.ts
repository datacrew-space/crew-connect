// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { StoredConnection, StoredSaasConnection } from "../../connection-store.ts";
import type { ResolvedCredential } from "../../core/types.ts";
import type { OAuthAuthorizationState } from "../../oauth/oauth-flow-service.ts";
import type { OwnerId } from "../../owner.ts";
import type { SecretRecord } from "../secrets/secret-records.ts";
import type { SecretVault } from "../secrets/secret-vault.ts";
import type { LinkedApproval } from "./client-app-store.ts";
import type { RuntimeRow } from "./runtime-sql.ts";

import { createHash, timingSafeEqual } from "node:crypto";
import { secretRecords } from "../secrets/secret-records.ts";
import { endApprovals } from "./client-app-store.ts";
import { initializeRetirement, lockRetirement, retirementMatches } from "./connection-retirement.ts";
import { queueSaasConnections, queueSaasRequests } from "./saas-project-store.ts";

export interface ConnectionRequest {
  connectionRequestId: string;
  service: string;
  status: "initiated" | "connected" | "failed" | "expired";
  appId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  expiresAt: string;
  createdAt: number;
  updatedAt: number;
}

export interface PendingConnectionRequest extends OAuthAuthorizationState {
  connectionName: string;
  connectionRequestId: string;
  expiresAt: string;
  returnUri?: string;
  target?: Pick<StoredConnection, "id" | "revision">;
  /** Hash of the secret held by the one browser that may claim this request. Absent: any callback may. */
  browserBindingHash?: string;
  /** The app this sign-in was made through. Only that app is approved once the account is linked. */
  approval?: LinkedApproval;
}

/** What a pending request keeps of its browser secret. */
export function browserBindingHash(secret: string): string {
  return createHash("sha256").update(secret).digest("base64url");
}

/** Whether a claim presenting `secret` may act on `pending`. */
export function matchesBrowserBinding(pending: PendingConnectionRequest, secret: string | undefined): boolean {
  if (pending.browserBindingHash === undefined) return true;
  if (secret === undefined) return false;
  const expected = Buffer.from(pending.browserBindingHash);
  const actual = Buffer.from(browserBindingHash(secret));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface RequestStatement {
  sql: string;
  values: (string | number | null)[];
}

export interface PendingSaasRequest {
  connectionRequestId: string;
  connectionId: string;
  owner: OwnerId;
  service: string;
  connectionName: string;
  managedProjectId: string;
  providerConfigId: string;
  externalUserId: string;
  createdAt: string;
  expiresAt: string;
  returnUri?: string;
  target?: Pick<StoredConnection, "id" | "revision">;
  comment?: string | null;
}

export interface SaasRequestLease {
  pending: PendingSaasRequest;
  leaseId: string;
  phase: "creating" | "pending" | "candidate";
  remoteRequestId: string | null;
  candidate?: SaasCandidate;
  pollAttempts: number;
}

export interface SaasCandidate {
  connectedAccountId: string;
  profile: StoredSaasConnection["profile"];
  status: StoredSaasConnection["status"];
  comment: string | null;
}

/** Executes all statements atomically; each result contains its RETURNING/SELECT rows. */
export type RequestTransaction = (statements: RequestStatement[]) => Promise<RuntimeRow[][]>;

/** The request lifecycle every backend provides, without the SQL implementation's private state. */
export type IConnectionRequestStore = Pick<ConnectionRequestStore, keyof ConnectionRequestStore>;

/** Shared SQL lifecycle for SQLite, PostgreSQL and D1. Secrets use the runtime's codec. */
export class ConnectionRequestStore {
  private readonly transaction: RequestTransaction;
  private readonly vault: SecretVault;

  constructor(transaction: RequestTransaction, vault: SecretVault) {
    this.transaction = transaction;
    this.vault = vault;
  }

  async create(pending: PendingConnectionRequest): Promise<void> {
    const now = Date.parse(pending.createdAt);
    const value = await this.vault.sealFor(
      pending.owner,
      secretRecords.requestValue(pending.connectionRequestId),
      JSON.stringify(pending),
    );
    const fence = retirementMatches(
      pending.owner,
      pending.service,
      pending.connectionName,
      pending.retirementGeneration,
    );
    await this.transaction([
      initializeRetirement(pending.owner, pending.service, pending.connectionName, pending.retirementGeneration),
      lockRetirement(pending.owner, pending.service, pending.connectionName, pending.retirementGeneration),
      ...this.retireRequests(pending.owner, pending.service, now, fence),
      {
        sql: `insert into connection_requests (id, owner, service, state, phase, status, value, expires_at, created_at, updated_at, connection_name)
          select ?, ?, ?, ?, 'pending', 'initiated', ?, ?, ?, ?, ? where ${fence.sql}`,
        values: [
          pending.connectionRequestId,
          pending.owner,
          pending.service,
          pending.state,
          value,
          pending.expiresAt,
          now,
          now,
          pending.connectionName,
          ...fence.values,
        ],
      },
    ]);
  }

  async get(id: string, owner: OwnerId): Promise<ConnectionRequest | undefined> {
    const now = Date.now();
    const [[row]] = await this.transaction([
      {
        sql: "select id, service, status, app_id, error_code, error_message, expires_at, created_at, updated_at from connection_requests where id = ? and owner = ? and expires_at > ?",
        values: [id, owner, new Date(now - 86_400_000).toISOString()],
      },
    ]);
    if (!row) return undefined;
    return {
      connectionRequestId: row.id as string,
      service: row.service as string,
      status:
        row.status === "initiated" && Date.parse(row.expires_at as string) <= now
          ? "expired"
          : (row.status as ConnectionRequest["status"]),
      appId: row.app_id as string | null,
      errorCode: row.error_code as string | null,
      errorMessage: row.error_message as string | null,
      expiresAt: row.expires_at as string,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * Take a pending request for one callback. A browser-bound request is left untouched unless `browserSecret`
   * matches, so every caller that changes a request has proved it holds the browser first.
   */
  async claim(state: string, browserSecret?: string): Promise<PendingConnectionRequest | undefined> {
    const claimable = "kind = 'local' and state = ? and phase = 'pending' and expires_at > ?";
    const values = [state, new Date().toISOString()];
    const [[found]] = await this.transaction([
      { sql: `select id, owner, value from connection_requests where ${claimable}`, values },
    ]);
    if (!found) return undefined;
    const pending = JSON.parse(
      await this.vault.openFor(
        found.owner as OwnerId,
        secretRecords.requestValue(found.id as string),
        found.value as string,
      ),
    ) as PendingConnectionRequest;
    if (!matchesBrowserBinding(pending, browserSecret)) return undefined;
    const [[claimed]] = await this.transaction([
      {
        sql: `update connection_requests set phase = 'processing', updated_at = ? where ${claimable} returning id`,
        values: [Date.now(), ...values],
      },
    ]);
    return claimed ? pending : undefined;
  }

  async fail(id: string, errorCode: string, errorMessage: string): Promise<void> {
    await this.transaction([
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = ?, error_message = ?, value = null, updated_at = ?
        where kind = 'local' and id = ? and phase = 'processing'`,
        values: [errorCode, errorMessage, Date.now(), id],
      },
    ]);
  }

  async complete(
    pending: PendingConnectionRequest,
    credential: ResolvedCredential,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const id = pending.target?.id ?? crypto.randomUUID();
    const revision = crypto.randomUUID();
    const value = await this.vault.sealFor(
      pending.owner,
      secretRecords.connection(pending.service, pending.connectionName),
      JSON.stringify(credential),
    );
    const accountId =
      credential.authType !== "no_auth" && credential.metadata.providerAccountVerified === true
        ? credential.profile.accountId
        : null;
    signal?.throwIfAborted();
    const now = new Date();
    const fence = retirementMatches(
      pending.owner,
      pending.service,
      pending.connectionName,
      pending.retirementGeneration,
    );
    const active = `exists (select 1 from connection_requests where kind = 'local' and id = ? and phase = 'processing') and ${fence.sql}`;
    const write: RequestStatement = pending.target
      ? {
          sql: `update connections set value = ?, revision = ?, updated_at = ?, source = 'local',
            managed_project_id = null, provider_config_id = null, external_user_id = null, remote_account_id = null, local_request_id = null, provider_account_id = ? where id = ? and owner = ? and revision = ? and ${active}
            and (not exists (select 1 from trigger_subscriptions where connection_id = connections.id and mode <> 'resource-set' and status in ('active', 'deleting'))
              or (provider_account_id is not null and provider_account_id = ?)) returning id`,
          values: [
            value,
            revision,
            now.toISOString(),
            accountId,
            id,
            pending.owner,
            pending.target.revision,
            pending.connectionRequestId,
            ...fence.values,
            accountId,
          ],
        }
      : {
          sql: `insert into connections (owner, id, revision, service, connection_name, value, updated_at, provider_account_id)
        select ?, ?, ?, ?, ?, ?, ?, ? where ${active} returning id`,
          values: [
            pending.owner,
            id,
            revision,
            pending.service,
            pending.connectionName,
            value,
            now.toISOString(),
            accountId,
            pending.connectionRequestId,
            ...fence.values,
          ],
        };
    const results = await this.transaction([
      lockRetirement(pending.owner, pending.service, pending.connectionName, pending.retirementGeneration),
      { sql: "update connections set revision = revision where id = ?", values: [id] },
      queueSaasConnections(`id = ? and revision = ? and ${active}`, [
        id,
        pending.target?.revision ?? "",
        pending.connectionRequestId,
        ...fence.values,
      ]),
      write,
      {
        sql: `update connection_requests set phase = 'completed', status = 'connected', app_id = ?, value = null, updated_at = ?
          where kind = 'local' and id = ? and phase = 'processing' and exists (select 1 from connections where id = ? and revision = ?)`,
        values: [id, now.getTime(), pending.connectionRequestId, id, revision],
      },
      endApprovals(pending.owner, revision, credential),
    ]);
    return results[3].length ? id : undefined;
  }

  private retireRequests(
    owner: OwnerId,
    service: string,
    now: number,
    fence: RequestStatement = { sql: "1 = 1", values: [] },
  ): RequestStatement[] {
    const expired = `expires_at <= ? and ${fence.sql}`;
    const superseded = `owner = ? and service = ? and phase = 'pending' and ${fence.sql}`;
    const expiredValues = [new Date(now - 86_400_000).toISOString(), ...fence.values];
    const supersededValues = [owner, service, ...fence.values];
    return [
      queueSaasRequests(expired, expiredValues),
      queueSaasRequests(superseded, supersededValues),
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'request_expired',
          value = null, candidate_value = null, lease_id = null, lease_until = null, updated_at = ?
          where kind = 'saas' and phase <> 'completed' and ${expired}`,
        values: [now, ...expiredValues],
      },
      {
        sql: `delete from connection_requests where ${expired}`,
        values: expiredValues,
      },
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'request_superseded',
          error_message = 'A newer authorization request replaced this request.', value = null, candidate_value = null,
          lease_id = null, lease_until = null, updated_at = ? where ${superseded} and (kind = 'saas' or expires_at > ?)`,
        values: [now, ...supersededValues, new Date(now).toISOString()],
      },
    ];
  }

  async createSaas(pending: PendingSaasRequest): Promise<SaasRequestLease> {
    if (!this.vault.encrypted) throw new Error("SaaS requests require encrypted storage.");
    const id = pending.connectionRequestId;
    const value = await this.vault.sealFor(pending.owner, secretRecords.requestValue(id), JSON.stringify(pending));
    const leaseId = crypto.randomUUID();
    const returnUri = pending.returnUri
      ? await this.vault.sealFor(pending.owner, secretRecords.requestReturnUri(id), pending.returnUri)
      : null;
    const now = Date.now();
    await this.transaction([
      ...this.retireRequests(pending.owner, pending.service, now),
      {
        sql: `insert into connection_requests
          (id, owner, service, state, kind, phase, saas_phase, status, value, expires_at, created_at, updated_at,
           managed_project_id, provider_config_id, external_user_id, lease_id, lease_until, return_uri)
          values (?, ?, ?, ?, 'saas', 'pending', 'creating', 'initiated', ?, ?, ?, ?,
          (select managed_project_id from managed_project where managed_project_id = ?), ?, ?, ?, ?, ?)`,
        values: [
          pending.connectionRequestId,
          pending.owner,
          pending.service,
          crypto.randomUUID(),
          value,
          pending.expiresAt,
          Date.parse(pending.createdAt),
          now,
          pending.managedProjectId,
          pending.providerConfigId,
          pending.externalUserId,
          leaseId,
          now + 45_000,
          returnUri,
        ],
      },
    ]);
    return { pending, leaseId, phase: "creating", remoteRequestId: null, pollAttempts: 0 };
  }

  async claimSaas(id: string, owner: OwnerId, now: number = Date.now()): Promise<SaasRequestLease | undefined> {
    const leaseId = crypto.randomUUID();
    const [[row]] = await this.transaction([
      {
        sql: `update connection_requests set lease_id = ?, lease_until = ?, updated_at = ?
        where id = ? and owner = ? and kind = 'saas' and phase = 'pending' and expires_at > ?
        and next_poll_at <= ? and (lease_until is null or lease_until <= ?) returning *`,
        values: [leaseId, now + 45_000, now, id, owner, new Date(now - 86_400_000).toISOString(), now, now],
      },
    ]);
    if (!row) return undefined;
    const open = async (record: SecretRecord, stored: unknown) =>
      JSON.parse(await this.vault.openFor(owner, record, stored as string));
    return {
      pending: (await open(secretRecords.requestValue(id), row.value)) as PendingSaasRequest,
      leaseId,
      pollAttempts: Number(row.poll_attempts),
      phase: row.saas_phase as SaasRequestLease["phase"],
      remoteRequestId: row.remote_request_id as string | null,
      candidate: row.candidate_value
        ? ({
            ...(await open(secretRecords.requestCandidate(id), row.candidate_value)),
            connectedAccountId: row.remote_account_id,
          } as SaasCandidate)
        : undefined,
    };
  }

  async saveSaasRequest(lease: SaasRequestLease, remoteRequestId: string, expiresAt?: string): Promise<boolean> {
    const now = Date.now();
    const [[row]] = await this.transaction([
      {
        sql: `update connection_requests set remote_request_id = ?, expires_at = coalesce(?, expires_at), saas_phase = 'pending', updated_at = ?
        where id = ? and kind = 'saas' and phase = 'pending' and saas_phase = 'creating' and lease_id = ? and lease_until > ? returning id`,
        values: [remoteRequestId, expiresAt ?? null, now, lease.pending.connectionRequestId, lease.leaseId, now],
      },
    ]);
    return !!row;
  }

  async saveSaasCandidate(lease: SaasRequestLease, candidate: SaasCandidate): Promise<boolean> {
    const value = await this.vault.sealFor(
      lease.pending.owner,
      secretRecords.requestCandidate(lease.pending.connectionRequestId),
      JSON.stringify({ profile: candidate.profile, status: candidate.status, comment: candidate.comment }),
    );
    const now = Date.now();
    const [[row]] = await this.transaction([
      {
        sql: `update connection_requests set remote_account_id = ?, candidate_value = ?, saas_phase = 'candidate', updated_at = ?
        where id = ? and kind = 'saas' and phase = 'pending' and saas_phase = 'pending'
        and lease_id = ? and lease_until > ? returning id`,
        values: [candidate.connectedAccountId, value, now, lease.pending.connectionRequestId, lease.leaseId, now],
      },
    ]);
    return !!row;
  }

  async releaseSaas(lease: SaasRequestLease, nextPollAt: number, failed = false): Promise<boolean> {
    const now = Date.now();
    const [[row]] = await this.transaction([
      {
        sql: `update connection_requests set lease_id = null, lease_until = null, next_poll_at = ?, poll_attempts = ?
        where id = ? and kind = 'saas' and phase = 'pending' and lease_id = ? and lease_until > ? returning id`,
        values: [
          Math.max(nextPollAt, now + 2_000),
          failed ? lease.pollAttempts + 1 : 0,
          lease.pending.connectionRequestId,
          lease.leaseId,
          now,
        ],
      },
    ]);
    return !!row;
  }

  async failSaas(lease: SaasRequestLease, code: string, message: string): Promise<boolean> {
    const now = Date.now();
    const active = "id = ? and lease_id = ? and lease_until > ? and phase = 'pending' and kind = 'saas'";
    const values = [lease.pending.connectionRequestId, lease.leaseId, now];
    const [, rows] = await this.transaction([
      queueSaasRequests(active, values),
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = ?, error_message = ?,
          value = null, candidate_value = null, lease_id = null, lease_until = null, updated_at = ? where ${active} returning id`,
        values: [code, message, now, ...values],
      },
    ]);
    return rows.length > 0;
  }

  async getSaasReturnUri(id: string, owner: OwnerId): Promise<string | undefined> {
    const [[row]] = await this.transaction([
      {
        sql: "select return_uri from connection_requests where id = ? and owner = ? and kind = 'saas' and phase = 'completed' and expires_at > ?",
        values: [id, owner, new Date(Date.now() - 86_400_000).toISOString()],
      },
    ]);
    return row?.return_uri
      ? this.vault.openFor(owner, secretRecords.requestReturnUri(id), row.return_uri as string)
      : undefined;
  }

  async cancelSaas(id: string, owner: OwnerId): Promise<void> {
    await this.transaction([
      queueSaasRequests("id = ? and owner = ?", [id, owner]),
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'request_cancelled',
          value = null, candidate_value = null, lease_id = null, lease_until = null, updated_at = ?
          where id = ? and owner = ? and kind = 'saas' and phase <> 'completed'`,
        values: [Date.now(), id, owner],
      },
    ]);
  }

  async expireSaas(now: number = Date.now()): Promise<void> {
    await this.transaction([
      queueSaasRequests("expires_at <= ?", [new Date(now - 86_400_000).toISOString()]),
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'request_expired',
          value = null, candidate_value = null, lease_id = null, lease_until = null, updated_at = ?
          where kind = 'saas' and phase <> 'completed' and expires_at <= ?`,
        values: [now, new Date(now - 86_400_000).toISOString()],
      },
    ]);
  }

  async completeSaas(lease: SaasRequestLease): Promise<"connected" | "conflict" | "lease_lost"> {
    const { pending } = lease;
    const now = Date.now();
    const id = pending.target?.id ?? pending.connectionId;
    const revision = crypto.randomUUID();
    const active = `id = ? and kind = 'saas' and phase = 'pending' and saas_phase = 'candidate'
      and lease_id = ? and lease_until > ? and expires_at > ?`;
    const activeValues = [pending.connectionRequestId, lease.leaseId, now, new Date(now - 86_400_000).toISOString()];
    const target = pending.target
      ? "exists (select 1 from connections where id = ? and revision = ? and not exists (select 1 from trigger_subscriptions where connection_id = connections.id and mode <> 'resource-set' and status in ('active', 'deleting')))"
      : "not exists (select 1 from connections where owner = ? and service = ? and connection_name = ?)";
    const targetValues = pending.target
      ? [id, pending.target.revision]
      : [pending.owner, pending.service, pending.connectionName];
    // A stored value is bound to its record, so the candidate is sealed again for the connection it becomes.
    const [[candidate]] = await this.transaction([
      { sql: `select candidate_value from connection_requests where ${active}`, values: activeValues },
    ]);
    if (!candidate) return "lease_lost";
    const display = await this.vault.openFor(
      pending.owner,
      secretRecords.requestCandidate(pending.connectionRequestId),
      candidate.candidate_value as string,
    );
    const value = await this.vault.sealFor(
      pending.owner,
      secretRecords.connection(pending.service, pending.connectionName),
      display,
    );
    const results = await this.transaction([
      { sql: "update connections set revision = revision where id = ?", values: [id] },
      queueSaasConnections(
        `id = ? and revision = ? and exists (select 1 from connection_requests where ${active} and remote_account_id <> connections.remote_account_id)`,
        [id, pending.target?.revision ?? "", ...activeValues],
      ),
      {
        sql: `insert into connections
          (owner, id, revision, service, connection_name, value, updated_at, source, managed_project_id, provider_config_id, external_user_id, remote_account_id, local_request_id)
          select owner, ?, ?, service, ?, ?, ?, 'saas', managed_project_id, provider_config_id, external_user_id, remote_account_id, id
          from connection_requests where ${active} and ${target}
          on conflict (id) do update set revision = excluded.revision, value = excluded.value, updated_at = excluded.updated_at,
            source = excluded.source, managed_project_id = excluded.managed_project_id, provider_config_id = excluded.provider_config_id,
            external_user_id = excluded.external_user_id, remote_account_id = excluded.remote_account_id, local_request_id = excluded.local_request_id returning id`,
        values: [
          id,
          revision,
          pending.connectionName,
          value,
          new Date(now).toISOString(),
          ...activeValues,
          ...targetValues,
        ],
      },
      {
        sql: `update connection_requests set phase = 'completed', status = 'connected', app_id = ?, value = null,
          candidate_value = null, lease_id = null, lease_until = null, updated_at = ?
          where ${active} and exists (select 1 from connections where id = ? and revision = ?) returning id`,
        values: [id, now, ...activeValues, id, revision],
      },
      queueSaasRequests(active, activeValues),
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'request_key_conflict', error_message = 'The connection changed during authorization.',
          value = null, candidate_value = null, lease_id = null, lease_until = null, updated_at = ? where ${active} returning id`,
        values: [now, ...activeValues],
      },
    ]);
    return results[3].length ? "connected" : results[5].length ? "conflict" : "lease_lost";
  }
}
