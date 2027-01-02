// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { TokenPolicy } from "../../../core/action-policy.ts";
import type {
  IMarketplaceStore,
  ProviderPreference,
  StoredMarketplaceConfig,
} from "../../../marketplace/marketplace-service.ts";
import type { IOAuthClientConfigStore, OAuthClientConfig } from "../../../oauth/oauth-client-config-service.ts";
import type { OwnerId } from "../../../owner.ts";
import type { D1DatabaseBinding } from "../../cloudflare/cloudflare-bindings.ts";
import type { ISecretCodec } from "../../secrets/secret-codec-core.ts";
import type { RequestStatement, RequestTransaction } from "../connection-request-store.ts";
import type {
  CompleteIdempotencyInput,
  IdempotencyClaimInput,
  IdempotencyClaimResult,
  IIdempotencyStore,
} from "../idempotency-store.ts";
import type { RuntimeDatabase } from "../runtime-database.ts";
import type { IRuntimePolicyStore, RuntimePolicyRecord } from "../runtime-policy-store.ts";
import type { RuntimeRow } from "../runtime-sql.ts";
import type { IRunLogStore, RunLog, RunLogListInput, RunLogPage, RunLogWriteResult } from "../runtime-store.ts";
import type { IRuntimeTokenStore, RuntimeTokenRecord } from "../runtime-token-service.ts";
import type { SqlRead } from "../sql-secrets.ts";

import { parseRuntimeActionHttpResult } from "../../api/runtime-api.ts";
import { PlainTextSecretCodec } from "../../secrets/secret-codec-core.ts";
import { secretContext, secretRecords } from "../../secrets/secret-records.ts";
import { SecretVault } from "../../secrets/secret-vault.ts";
import { SqlClientAppStore } from "../client-app-store.ts";
import { ConnectionRequestStore } from "../connection-request-store.ts";
import { SqlConnectionStore } from "../connection-store.ts";
import { SqlOAuthStateStore } from "../oauth-state-store.ts";
import { SqlOwnerKeyStore } from "../owner-key-store.ts";
import {
  listRunLogs,
  parseJson,
  readRunLogRow,
  readRuntimePolicyRow,
  readRuntimeTokenRow,
  readString,
  runtimeTokenColumns,
} from "../runtime-sql.ts";
import { DEFAULT_RUN_LIMIT } from "../runtime-store.ts";
import { SaasProjectStore } from "../saas-project-store.ts";
import { SqlSlackPersonStore } from "../slack-person-store.ts";
import { SqlSlackSignInStore } from "../slack-sign-in-store.ts";
import { SqlSpentLinkStore } from "../spent-link-store.ts";
import { deleteOwnerStatements, planOwnerKeyChange, planServiceKeyChange } from "../sql-secrets.ts";
import { SqlTriggerStore } from "../trigger-store.ts";

type SecretJsonTable = "oauth_client_configs";

export interface D1RuntimeDatabaseOptions {
  runLimit?: number;
  secretCodec?: ISecretCodec;
}

export class D1RuntimeDatabase implements RuntimeDatabase {
  readonly saasProjectStore: SaasProjectStore;
  readonly connectionRequestStore: ConnectionRequestStore;
  readonly connectionStore: SqlConnectionStore;
  readonly triggerStore: SqlTriggerStore;
  readonly oauthClientConfigStore: D1OAuthClientConfigStore;
  readonly oauthStateStore: SqlOAuthStateStore;
  readonly slackPersonStore: SqlSlackPersonStore;
  readonly spentLinkStore: SqlSpentLinkStore;
  readonly slackSignInStore: SqlSlackSignInStore;
  readonly clientAppStore: SqlClientAppStore;
  readonly runtimeTokenStore: D1RuntimeTokenStore;
  readonly runtimePolicyStore: D1RuntimePolicyStore;
  readonly runLogStore: D1RunLogStore;
  readonly idempotencyStore: D1IdempotencyStore;
  readonly marketplaceStore: IMarketplaceStore;

  private readonly database: D1DatabaseBinding;
  private readonly secretCodec: ISecretCodec;

  constructor(database: D1DatabaseBinding, options: D1RuntimeDatabaseOptions = {}) {
    const secretCodec = options.secretCodec ?? new PlainTextSecretCodec();
    const transaction: RequestTransaction = async (statements) => {
      const results = await database.batch(statements.map(({ sql, values }) => database.prepare(sql).bind(...values)));
      return results.map((result) => result.results ?? []);
    };
    this.database = database;
    this.secretCodec = secretCodec;
    const vault = new SecretVault(secretCodec, new SqlOwnerKeyStore(transaction));
    this.connectionRequestStore = new ConnectionRequestStore(transaction, vault);
    this.connectionStore = new SqlConnectionStore(transaction, vault);
    this.triggerStore = new SqlTriggerStore(transaction, vault);
    this.saasProjectStore = new SaasProjectStore(transaction, vault);
    this.oauthClientConfigStore = new D1OAuthClientConfigStore(database, secretCodec);
    this.oauthStateStore = new SqlOAuthStateStore(transaction, vault);
    this.slackPersonStore = new SqlSlackPersonStore(transaction);
    this.spentLinkStore = new SqlSpentLinkStore(transaction);
    this.slackSignInStore = new SqlSlackSignInStore(transaction);
    this.clientAppStore = new SqlClientAppStore(transaction);
    this.runtimeTokenStore = new D1RuntimeTokenStore(database);
    this.runtimePolicyStore = new D1RuntimePolicyStore(database);
    this.runLogStore = new D1RunLogStore(database, options.runLimit ?? DEFAULT_RUN_LIMIT);
    this.idempotencyStore = new D1IdempotencyStore(database, vault);
    this.marketplaceStore = new D1MarketplaceStore(database);
  }

  // D1 has no interactive transaction: each step reads first and then writes in one batch, so nothing else may be
  // writing meanwhile.

  async rotateSecretCodec(nextSecretCodec: ISecretCodec): Promise<void> {
    await this.write(await planServiceKeyChange(this.read, this.secretCodec, nextSecretCodec));
  }

  /** Give one owner a new key. False when the owner has none. */
  async rotateOwnerKey(owner: OwnerId): Promise<boolean> {
    const writes = await planOwnerKeyChange(this.read, this.secretCodec, owner);
    await this.write(writes);
    return writes.length > 0;
  }

  async deleteOwner(owner: OwnerId): Promise<void> {
    await this.write(deleteOwnerStatements(owner));
  }

  private readonly read: SqlRead = async ({ sql, values }) => {
    const { results } = await this.database
      .prepare(sql)
      .bind(...values)
      .all<RuntimeRow>();
    return results;
  };

  private async write(statements: RequestStatement[]): Promise<void> {
    if (!statements.length) return;
    await this.database.batch(statements.map(({ sql, values }) => this.database.prepare(sql).bind(...values)));
  }
}

class D1MarketplaceStore implements IMarketplaceStore {
  private readonly database: D1DatabaseBinding;

  constructor(database: D1DatabaseBinding) {
    this.database = database;
  }

  async getConfig(): Promise<StoredMarketplaceConfig | undefined> {
    const row = await this.database.prepare("select value from marketplace_config where id = 1").first<RuntimeRow>();
    return row ? parseJson<StoredMarketplaceConfig>(readString(row, "value")) : undefined;
  }

  async setConfig(config: StoredMarketplaceConfig): Promise<void> {
    await this.database
      .prepare(
        "insert into marketplace_config (id, value) values (1, ?) on conflict(id) do update set value = excluded.value",
      )
      .bind(JSON.stringify(config))
      .run();
  }

  async deleteConfig(): Promise<void> {
    await this.database.prepare("delete from marketplace_config where id = 1").run();
  }

  async listProviderPreferences(): Promise<ProviderPreference[]> {
    const { results } = await this.database
      .prepare("select service, enabled, created_at, updated_at from provider_preferences order by service")
      .all<RuntimeRow>();
    return results.map((row) => ({
      service: readString(row, "service"),
      enabled: row.enabled === 1,
      createdAt: readString(row, "created_at"),
      updatedAt: readString(row, "updated_at"),
    }));
  }

  async setProviderPreference(preference: ProviderPreference): Promise<void> {
    await this.database
      .prepare(
        "insert into provider_preferences (service, enabled, created_at, updated_at) values (?, ?, ?, ?) on conflict(service) do update set enabled = excluded.enabled, updated_at = excluded.updated_at",
      )
      .bind(preference.service, preference.enabled ? 1 : 0, preference.createdAt, preference.updatedAt)
      .run();
  }
}

export class D1OAuthClientConfigStore implements IOAuthClientConfigStore {
  private readonly database: D1DatabaseBinding;
  private readonly secretCodec: ISecretCodec;

  constructor(database: D1DatabaseBinding, secretCodec: ISecretCodec) {
    this.database = database;
    this.secretCodec = secretCodec;
  }

  async get(service: string): Promise<OAuthClientConfig | undefined> {
    return await getSecretJson<OAuthClientConfig>(this.database, this.secretCodec, "oauth_client_configs", service);
  }

  async set(config: OAuthClientConfig): Promise<void> {
    const context = secretContext(secretRecords.oauthClientConfig(config.service));
    const value = await this.secretCodec.encode(JSON.stringify(config), context);
    await this.database
      .prepare(
        `
        insert into oauth_client_configs (service, value, updated_at)
        values (?, ?, ?)
        on conflict(service) do update set value = excluded.value, updated_at = excluded.updated_at
      `,
      )
      .bind(config.service, value, new Date().toISOString())
      .run();
  }

  async delete(service: string): Promise<void> {
    await this.database.prepare("delete from oauth_client_configs where service = ?").bind(service).run();
  }

  async list(): Promise<OAuthClientConfig[]> {
    const { results } = await this.database
      .prepare("select service, value from oauth_client_configs order by service")
      .all<RuntimeRow>();
    return await Promise.all(
      results.map(async (row) => {
        const context = secretContext(secretRecords.oauthClientConfig(readString(row, "service")));
        return parseJson<OAuthClientConfig>(await this.secretCodec.decode(readString(row, "value"), context));
      }),
    );
  }
}

export class D1RuntimeTokenStore implements IRuntimeTokenStore {
  private readonly database: D1DatabaseBinding;

  constructor(database: D1DatabaseBinding) {
    this.database = database;
  }

  async add(record: RuntimeTokenRecord): Promise<void> {
    await this.database
      .prepare(
        `
        insert into runtime_tokens (
          ${runtimeTokenColumns}
        )
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .bind(
        record.id,
        record.name,
        record.tokenHash,
        JSON.stringify(record.allowedActions),
        JSON.stringify(record.blockedActions),
        JSON.stringify(record.allowedProxies),
        JSON.stringify(record.allowedConnections ?? []),
        JSON.stringify(record.allowedTriggers ?? []),
        record.createdAt,
        record.lastUsedAt ?? null,
        record.owner,
      )
      .run();
  }

  async list(): Promise<RuntimeTokenRecord[]> {
    const { results } = await this.database
      .prepare(
        `
        select ${runtimeTokenColumns}
        from runtime_tokens
        order by created_at desc, id desc
      `,
      )
      .all<RuntimeRow>();
    return results.map(readRuntimeTokenRow);
  }

  async findByHash(tokenHash: string): Promise<RuntimeTokenRecord | undefined> {
    const row = await this.database
      .prepare(
        `
        select ${runtimeTokenColumns}
        from runtime_tokens
        where token_hash = ?
      `,
      )
      .bind(tokenHash)
      .first<RuntimeRow>();
    return row ? readRuntimeTokenRow(row) : undefined;
  }

  async updatePolicy(id: string, policy: TokenPolicy): Promise<RuntimeTokenRecord | undefined> {
    const row = await this.database
      .prepare(
        `
        update runtime_tokens
        set allowed_actions = ?, blocked_actions = ?, allowed_proxies = ?, allowed_connections = ?, allowed_triggers = ?
        where id = ?
        returning ${runtimeTokenColumns}
      `,
      )
      .bind(
        JSON.stringify(policy.allowedActions),
        JSON.stringify(policy.blockedActions),
        JSON.stringify(policy.allowedProxies),
        JSON.stringify(policy.allowedConnections ?? []),
        JSON.stringify(policy.allowedTriggers ?? []),
        id,
      )
      .first<RuntimeRow>();
    return row ? readRuntimeTokenRow(row) : undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const result = await this.database.prepare("delete from runtime_tokens where id = ?").bind(id).run();
    return (result.meta.changes ?? 0) > 0;
  }

  async markUsed(id: string, usedAt: string): Promise<void> {
    await this.database.prepare("update runtime_tokens set last_used_at = ? where id = ?").bind(usedAt, id).run();
  }
}

export class D1RuntimePolicyStore implements IRuntimePolicyStore {
  private readonly database: D1DatabaseBinding;

  constructor(database: D1DatabaseBinding) {
    this.database = database;
  }

  async get(): Promise<RuntimePolicyRecord | undefined> {
    const row = await this.database
      .prepare("select value, updated_at from runtime_policy where id = 1")
      .first<RuntimeRow>();
    return row ? readRuntimePolicyRow(row) : undefined;
  }

  async set(record: RuntimePolicyRecord): Promise<void> {
    await this.database
      .prepare(
        `
        insert into runtime_policy (id, value, updated_at)
        values (1, ?, ?)
        on conflict(id) do update set value = excluded.value, updated_at = excluded.updated_at
      `,
      )
      .bind(JSON.stringify(record.rules), record.updatedAt)
      .run();
  }
}

export class D1IdempotencyStore implements IIdempotencyStore {
  private readonly database: D1DatabaseBinding;
  private readonly vault: SecretVault;

  constructor(database: D1DatabaseBinding, vault: SecretVault) {
    this.database = database;
    this.vault = vault;
  }

  async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimResult> {
    // D1 batches run in a single transaction, so the delete, insert, and select
    // behave like the SQLite and PostgreSQL claim, which wrap the same three
    // statements in one transaction. Issued separately, a concurrent claim's
    // expiry sweep can remove the competing row between the insert conflict and
    // the select, and the claim failed with an internal error instead of the
    // stored in_progress, conflict, or completed result.
    const results = await this.database.batch([
      this.database.prepare("delete from idempotency_records where expires_at <= ?").bind(input.now),
      this.database
        .prepare(
          `
          insert into idempotency_records (
            owner, key_hash, claim_id, request_hash, state, response_value, created_at, expires_at
          )
          values (?, ?, ?, ?, 'in_progress', null, ?, ?)
          on conflict(owner, key_hash) do nothing
          returning claim_id
        `,
        )
        .bind(input.owner, input.keyHash, input.claimId, input.requestHash, input.now, input.expiresAt),
      this.database
        .prepare("select request_hash, state, response_value from idempotency_records where owner = ? and key_hash = ?")
        .bind(input.owner, input.keyHash),
    ]);

    // Only this claim's insert returns a row; a conflicting insert returns none
    // and leaves the existing record to the select, exactly like the row count
    // the other backends read from their insert.
    if ((results[1]?.results?.length ?? 0) > 0) {
      return { kind: "acquired" };
    }
    const row = results[2]?.results?.[0];
    if (!row) {
      throw new Error("Idempotency record disappeared while claiming it.");
    }
    if (readString(row, "request_hash") !== input.requestHash) {
      return { kind: "conflict" };
    }
    if (readString(row, "state") === "in_progress") {
      return { kind: "in_progress" };
    }

    const response = parseRuntimeActionHttpResult(
      parseJson(
        await this.vault.openFor(
          input.owner,
          secretRecords.idempotency(input.keyHash),
          readString(row, "response_value"),
        ),
      ),
    );
    return { kind: "completed", response };
  }

  async complete(input: CompleteIdempotencyInput): Promise<boolean> {
    const value = await this.vault.sealFor(
      input.owner,
      secretRecords.idempotency(input.keyHash),
      JSON.stringify(input.response),
    );
    const result = await this.database
      .prepare(
        `
        update idempotency_records
        set state = 'completed', response_value = ?, expires_at = ?
        where key_hash = ?
          and claim_id = ?
          and request_hash = ?
          and owner = ?
          and state = 'in_progress'
      `,
      )
      .bind(value, input.expiresAt, input.keyHash, input.claimId, input.requestHash, input.owner)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }
}

export class D1RunLogStore implements IRunLogStore {
  private readonly database: D1DatabaseBinding;
  private readonly limit: number;

  constructor(database: D1DatabaseBinding, limit: number) {
    this.database = database;
    this.limit = limit;
  }

  async add(run: RunLog): Promise<RunLogWriteResult> {
    await this.database
      .prepare(
        `
        insert into runs (owner, id, service, action_id, caller, started_at, completed_at, ok, value)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(id) do update set
          service = excluded.service,
          action_id = excluded.action_id,
          caller = excluded.caller,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          ok = excluded.ok,
          value = excluded.value
      `,
      )
      .bind(
        run.owner,
        run.id,
        run.service,
        run.actionId,
        run.caller,
        run.startedAt,
        run.completedAt,
        run.ok ? 1 : 0,
        JSON.stringify(run),
      )
      .run();

    try {
      await this.database
        .prepare(
          `
          delete from runs
          where id in (
            select id from runs
            where owner = ?
            order by started_at desc, id desc
            limit -1 offset ?
          )
        `,
        )
        .bind(run.owner, this.limit)
        .run();
      return { retentionApplied: true };
    } catch {
      return { retentionApplied: false };
    }
  }

  async get(owner: OwnerId, id: string): Promise<RunLog | undefined> {
    const row = await this.database
      .prepare("select service, owner, value from runs where owner = ? and id = ?")
      .bind(owner, id)
      .first<RuntimeRow>();
    return row ? readRunLogRow(row) : undefined;
  }

  async list(owner: OwnerId, input: RunLogListInput = {}): Promise<RunLogPage> {
    return listRunLogs(
      owner,
      input,
      this.limit,
      () => "?",
      async (sql, values) => {
        const { results } = await this.database
          .prepare(sql)
          .bind(...values)
          .all<RuntimeRow>();
        return results;
      },
    );
  }
}

async function getSecretJson<T>(
  database: D1DatabaseBinding,
  secretCodec: ISecretCodec,
  table: SecretJsonTable,
  service: string,
): Promise<T | undefined> {
  const row = await database.prepare(`select value from ${table} where service = ?`).bind(service).first<RuntimeRow>();
  const context = secretContext(secretRecords.oauthClientConfig(service));
  return row ? parseJson<T>(await secretCodec.decode(readString(row, "value"), context)) : undefined;
}
