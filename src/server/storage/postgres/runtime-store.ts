// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { IConnectionStore } from "../../../connection-store.ts";
import type { TokenPolicy } from "../../../core/action-policy.ts";
import type { RuntimeLogger } from "../../../core/types.ts";
import type {
  IMarketplaceStore,
  ProviderPreference,
  StoredMarketplaceConfig,
} from "../../../marketplace/marketplace-service.ts";
import type { IOAuthClientConfigStore, OAuthClientConfig } from "../../../oauth/oauth-client-config-service.ts";
import type { OwnerId } from "../../../owner.ts";
import type { ISecretCodec } from "../../secrets/secret-codec-core.ts";
import type { RequestStatement, RequestTransaction } from "../connection-request-store.ts";
import type {
  CompleteIdempotencyInput,
  IdempotencyClaimInput,
  IdempotencyClaimResult,
  IIdempotencyStore,
} from "../idempotency-store.ts";
import type { MigrationSource } from "../migration-source.ts";
import type { RuntimeDatabase } from "../runtime-database.ts";
import type { IRuntimePolicyStore, RuntimePolicyRecord } from "../runtime-policy-store.ts";
import type { RuntimeRow } from "../runtime-sql.ts";
import type { IRunLogStore, RunLog, RunLogListInput, RunLogPage, RunLogWriteResult } from "../runtime-store.ts";
import type { IRuntimeTokenStore, RuntimeTokenRecord } from "../runtime-token-service.ts";
import type { SqlRead } from "../sql-secrets.ts";
import type { PoolClient } from "pg";

import { Pool } from "pg";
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
import { assertPostgresSchemaReady } from "./migrations.ts";

export interface PostgresRuntimeDatabaseOptions {
  logger?: RuntimeLogger;
  runLimit?: number;
  secretCodec?: ISecretCodec;
  poolMax?: number;
  connectionTimeoutMs?: number;
  migrations?: MigrationSource;
}

export class PostgresRuntimeDatabase implements RuntimeDatabase {
  readonly saasProjectStore: SaasProjectStore;
  readonly connectionRequestStore: ConnectionRequestStore;
  readonly connectionStore: IConnectionStore;
  readonly triggerStore: SqlTriggerStore;
  readonly oauthClientConfigStore: IOAuthClientConfigStore;
  readonly oauthStateStore: SqlOAuthStateStore;
  readonly slackPersonStore: SqlSlackPersonStore;
  readonly spentLinkStore: SqlSpentLinkStore;
  readonly slackSignInStore: SqlSlackSignInStore;
  readonly clientAppStore: SqlClientAppStore;
  readonly runtimeTokenStore: IRuntimeTokenStore;
  readonly runtimePolicyStore: IRuntimePolicyStore;
  readonly runLogStore: IRunLogStore;
  readonly idempotencyStore: IIdempotencyStore;
  readonly marketplaceStore: IMarketplaceStore;

  private readonly pool: Pool;
  private readonly secretCodec: ISecretCodec;

  private constructor(pool: Pool, options: PostgresRuntimeDatabaseOptions) {
    this.pool = pool;
    this.secretCodec = options.secretCodec ?? new PlainTextSecretCodec();
    const transaction: RequestTransaction = (statements) =>
      runInTransaction(pool, async (client) => {
        // Serialize request transitions across processes, including first requests with no row to lock.
        await client.query("select pg_advisory_xact_lock(1326382671, 2)");
        const results: Record<string, unknown>[][] = [];
        for (const { sql, values } of statements) {
          let index = 0;
          results.push(
            (
              await client.query(
                sql.replaceAll("?", () => `$${++index}`),
                values,
              )
            ).rows,
          );
        }
        return results;
      });
    const vault = new SecretVault(this.secretCodec, new SqlOwnerKeyStore(transaction));
    this.connectionRequestStore = new ConnectionRequestStore(transaction, vault);
    this.connectionStore = new SqlConnectionStore(transaction, vault);
    this.triggerStore = new SqlTriggerStore(transaction, vault);
    this.saasProjectStore = new SaasProjectStore(transaction, vault);
    this.oauthClientConfigStore = new PostgresOAuthClientConfigStore(pool, this.secretCodec);
    this.oauthStateStore = new SqlOAuthStateStore(transaction, vault);
    this.slackPersonStore = new SqlSlackPersonStore(transaction);
    this.spentLinkStore = new SqlSpentLinkStore(transaction);
    this.slackSignInStore = new SqlSlackSignInStore(transaction);
    this.clientAppStore = new SqlClientAppStore(transaction);
    this.runtimeTokenStore = new PostgresRuntimeTokenStore(pool);
    this.runtimePolicyStore = new PostgresRuntimePolicyStore(pool);
    this.runLogStore = new PostgresRunLogStore(pool, options.runLimit ?? DEFAULT_RUN_LIMIT);
    this.idempotencyStore = new PostgresIdempotencyStore(pool, vault);
    this.marketplaceStore = new PostgresMarketplaceStore(pool);
  }

  static async open(
    connectionString: string,
    options: PostgresRuntimeDatabaseOptions = {},
  ): Promise<PostgresRuntimeDatabase> {
    const pool = new Pool({
      application_name: "open-connector",
      connectionString,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
      max: options.poolMax ?? 10,
    });
    pool.on("error", (error) => {
      options.logger?.error({ err: error }, "postgres idle client error");
    });

    try {
      await assertPostgresSchemaReady(pool, options.migrations);
      return new PostgresRuntimeDatabase(pool, options);
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async resetRuntimeData(): Promise<void> {
    await runInTransaction(this.pool, async (client) => {
      await client.query("select pg_advisory_xact_lock(1326382671, 2)");
      await client.query("update connection_retirements set generation = $1", [crypto.randomUUID()]);
      await client.query(`
        delete from oauth_sources;
        delete from saas_cleanup;
        delete from managed_project;
        delete from trigger_subscriptions;
      delete from connections;
        delete from oauth_client_configs;
        delete from oauth_states;
        delete from connection_requests;
        delete from runtime_tokens;
        delete from runtime_policy;
        delete from runs;
        delete from idempotency_records;
        delete from marketplace_config;
        delete from provider_preferences;
        delete from slack_people;
        delete from slack_sign_ins;
        delete from client_apps;
        delete from app_approvals;
        delete from owner_keys;
      `);
    });
  }

  async rotateSecretCodec(nextSecretCodec: ISecretCodec): Promise<void> {
    await this.maintain((read) => planServiceKeyChange(read, this.secretCodec, nextSecretCodec));
  }

  /** Give one owner a new key. False when the owner has none. Stop other servers first. */
  async rotateOwnerKey(owner: OwnerId): Promise<boolean> {
    let found = false;
    await this.maintain(async (read) => {
      const writes = await planOwnerKeyChange(read, this.secretCodec, owner);
      found = writes.length > 0;
      return writes;
    });
    return found;
  }

  async deleteOwner(owner: OwnerId): Promise<void> {
    await this.maintain(async () => deleteOwnerStatements(owner));
  }

  /** Reads and writes of one maintenance step in one transaction: everything changes or nothing does. */
  private async maintain(plan: (read: SqlRead) => Promise<RequestStatement[]>): Promise<void> {
    await runInTransaction(this.pool, async (client) => {
      await client.query("select pg_advisory_xact_lock(1326382671, 2)");
      await client.query(
        "lock table connections, oauth_client_configs, oauth_states, connection_requests, idempotency_records, managed_project, oauth_sources, saas_cleanup, instance_identity, trigger_subscriptions, slack_sign_ins, owner_keys in access exclusive mode",
      );
      const run = async ({ sql, values }: RequestStatement): Promise<RuntimeRow[]> => {
        let index = 0;
        return (
          await client.query<RuntimeRow>(
            sql.replaceAll("?", () => `$${++index}`),
            values,
          )
        ).rows;
      };
      for (const write of await plan(run)) await run(write);
    });
  }
}

class PostgresMarketplaceStore implements IMarketplaceStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async getConfig(): Promise<StoredMarketplaceConfig | undefined> {
    const result = await this.pool.query<RuntimeRow>("select value from marketplace_config where id = 1");
    const row = result.rows[0];
    return row ? parseJson<StoredMarketplaceConfig>(readString(row, "value")) : undefined;
  }

  async setConfig(config: StoredMarketplaceConfig): Promise<void> {
    await this.pool.query(
      "insert into marketplace_config (id, value) values (1, $1) on conflict(id) do update set value = excluded.value",
      [JSON.stringify(config)],
    );
  }

  async deleteConfig(): Promise<void> {
    await this.pool.query("delete from marketplace_config where id = 1");
  }

  async listProviderPreferences(): Promise<ProviderPreference[]> {
    const result = await this.pool.query<RuntimeRow>(
      "select service, enabled, created_at, updated_at from provider_preferences order by service",
    );
    return result.rows.map((row) => ({
      service: readString(row, "service"),
      enabled: row.enabled === true,
      createdAt: readString(row, "created_at"),
      updatedAt: readString(row, "updated_at"),
    }));
  }

  async setProviderPreference(preference: ProviderPreference): Promise<void> {
    await this.pool.query(
      "insert into provider_preferences (service, enabled, created_at, updated_at) values ($1, $2, $3, $4) on conflict(service) do update set enabled = excluded.enabled, updated_at = excluded.updated_at",
      [preference.service, preference.enabled, preference.createdAt, preference.updatedAt],
    );
  }
}

class PostgresOAuthClientConfigStore implements IOAuthClientConfigStore {
  private readonly pool: Pool;
  private readonly secretCodec: ISecretCodec;

  constructor(pool: Pool, secretCodec: ISecretCodec) {
    this.pool = pool;
    this.secretCodec = secretCodec;
  }

  async get(service: string): Promise<OAuthClientConfig | undefined> {
    const result = await this.pool.query<RuntimeRow>("select value from oauth_client_configs where service = $1", [
      service,
    ]);
    const row = result.rows[0];
    if (!row) return undefined;
    const context = secretContext(secretRecords.oauthClientConfig(service));
    return parseJson<OAuthClientConfig>(await this.secretCodec.decode(readString(row, "value"), context));
  }

  async set(config: OAuthClientConfig): Promise<void> {
    const context = secretContext(secretRecords.oauthClientConfig(config.service));
    const value = await this.secretCodec.encode(JSON.stringify(config), context);
    await this.pool.query(
      `
        insert into oauth_client_configs (service, value, updated_at)
        values ($1, $2, $3)
        on conflict(service) do update set value = excluded.value, updated_at = excluded.updated_at
      `,
      [config.service, value, new Date().toISOString()],
    );
  }

  async delete(service: string): Promise<void> {
    await this.pool.query("delete from oauth_client_configs where service = $1", [service]);
  }

  async list(): Promise<OAuthClientConfig[]> {
    const result = await this.pool.query<RuntimeRow>(
      "select service, value from oauth_client_configs order by service",
    );
    return await Promise.all(
      result.rows.map(async (row) => {
        const context = secretContext(secretRecords.oauthClientConfig(readString(row, "service")));
        return parseJson<OAuthClientConfig>(await this.secretCodec.decode(readString(row, "value"), context));
      }),
    );
  }
}

class PostgresRuntimeTokenStore implements IRuntimeTokenStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async add(record: RuntimeTokenRecord): Promise<void> {
    await this.pool.query(
      `
        insert into runtime_tokens (
          ${runtimeTokenColumns}
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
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
      ],
    );
  }

  async list(): Promise<RuntimeTokenRecord[]> {
    const result = await this.pool.query<RuntimeRow>(`
      select ${runtimeTokenColumns}
      from runtime_tokens
      order by created_at desc, id desc
    `);
    return result.rows.map(readRuntimeTokenRow);
  }

  async findByHash(tokenHash: string): Promise<RuntimeTokenRecord | undefined> {
    const result = await this.pool.query<RuntimeRow>(
      `
        select ${runtimeTokenColumns}
        from runtime_tokens
        where token_hash = $1
      `,
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? readRuntimeTokenRow(row) : undefined;
  }

  async updatePolicy(id: string, policy: TokenPolicy): Promise<RuntimeTokenRecord | undefined> {
    const result = await this.pool.query<RuntimeRow>(
      `
        update runtime_tokens
        set allowed_actions = $1, blocked_actions = $2, allowed_proxies = $3, allowed_connections = $4, allowed_triggers = $5
        where id = $6
        returning ${runtimeTokenColumns}
      `,
      [
        JSON.stringify(policy.allowedActions),
        JSON.stringify(policy.blockedActions),
        JSON.stringify(policy.allowedProxies),
        JSON.stringify(policy.allowedConnections ?? []),
        JSON.stringify(policy.allowedTriggers ?? []),
        id,
      ],
    );
    const row = result.rows[0];
    return row ? readRuntimeTokenRow(row) : undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const result = await this.pool.query("delete from runtime_tokens where id = $1", [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async markUsed(id: string, usedAt: string): Promise<void> {
    await this.pool.query("update runtime_tokens set last_used_at = $1 where id = $2", [usedAt, id]);
  }
}

class PostgresRuntimePolicyStore implements IRuntimePolicyStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async get(): Promise<RuntimePolicyRecord | undefined> {
    const result = await this.pool.query<RuntimeRow>("select value, updated_at from runtime_policy where id = 1");
    const row = result.rows[0];
    return row ? readRuntimePolicyRow(row) : undefined;
  }

  async set(record: RuntimePolicyRecord): Promise<void> {
    await this.pool.query(
      `
        insert into runtime_policy (id, value, updated_at)
        values (1, $1, $2)
        on conflict(id) do update set value = excluded.value, updated_at = excluded.updated_at
      `,
      [JSON.stringify(record.rules), record.updatedAt],
    );
  }
}

class PostgresIdempotencyStore implements IIdempotencyStore {
  private readonly pool: Pool;
  private readonly vault: SecretVault;

  constructor(pool: Pool, vault: SecretVault) {
    this.pool = pool;
    this.vault = vault;
  }

  async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimResult> {
    const claim = await runInTransaction(this.pool, async (client) => {
      await client.query("delete from idempotency_records where expires_at <= $1", [input.now]);
      const inserted = await client.query(
        `
          insert into idempotency_records (
            owner, key_hash, claim_id, request_hash, state, response_value, created_at, expires_at
          )
          values ($1, $2, $3, $4, 'in_progress', null, $5, $6)
          on conflict(owner, key_hash) do nothing
          returning key_hash
        `,
        [input.owner, input.keyHash, input.claimId, input.requestHash, input.now, input.expiresAt],
      );
      if ((inserted.rowCount ?? 0) > 0) {
        return { kind: "acquired" } as const;
      }

      const existing = await client.query<RuntimeRow>(
        "select request_hash, state, response_value from idempotency_records where owner = $1 and key_hash = $2",
        [input.owner, input.keyHash],
      );
      return { kind: "existing", row: existing.rows[0]! } as const;
    });

    if (claim.kind === "acquired") {
      return claim;
    }
    if (readString(claim.row, "request_hash") !== input.requestHash) {
      return { kind: "conflict" };
    }
    if (readString(claim.row, "state") === "in_progress") {
      return { kind: "in_progress" };
    }

    return {
      kind: "completed",
      response: parseRuntimeActionHttpResult(
        parseJson(
          await this.vault.openFor(
            input.owner,
            secretRecords.idempotency(input.keyHash),
            readString(claim.row, "response_value"),
          ),
        ),
      ),
    };
  }

  async complete(input: CompleteIdempotencyInput): Promise<boolean> {
    const result = await this.pool.query(
      `
        update idempotency_records
        set state = 'completed', response_value = $1, expires_at = $2
        where key_hash = $3
          and claim_id = $4
          and request_hash = $5
          and owner = $6
          and state = 'in_progress'
      `,
      [
        await this.vault.sealFor(input.owner, secretRecords.idempotency(input.keyHash), JSON.stringify(input.response)),
        input.expiresAt,
        input.keyHash,
        input.claimId,
        input.requestHash,
        input.owner,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }
}

class PostgresRunLogStore implements IRunLogStore {
  private readonly pool: Pool;
  private readonly limit: number;

  constructor(pool: Pool, limit: number) {
    this.pool = pool;
    this.limit = limit;
  }

  async add(run: RunLog): Promise<RunLogWriteResult> {
    await this.pool.query(
      `
        insert into runs (owner, id, service, action_id, caller, started_at, completed_at, ok, value)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict(id) do update set
          service = excluded.service,
          action_id = excluded.action_id,
          caller = excluded.caller,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          ok = excluded.ok,
          value = excluded.value
      `,
      [
        run.owner,
        run.id,
        run.service,
        run.actionId,
        run.caller,
        run.startedAt,
        run.completedAt,
        run.ok ? 1 : 0,
        JSON.stringify(run),
      ],
    );

    try {
      await this.pool.query(
        `
          delete from runs
          where id in (
            select id from runs
            where owner = $1
            order by started_at desc, id desc
            offset $2
          )
        `,
        [run.owner, this.limit],
      );
      return { retentionApplied: true };
    } catch {
      return { retentionApplied: false };
    }
  }

  async get(owner: OwnerId, id: string): Promise<RunLog | undefined> {
    const result = await this.pool.query<RuntimeRow>(
      "select service, owner, value from runs where owner = $1 and id = $2",
      [owner, id],
    );
    const row = result.rows[0];
    return row ? readRunLogRow(row) : undefined;
  }

  async list(owner: OwnerId, input: RunLogListInput = {}): Promise<RunLogPage> {
    return listRunLogs(
      owner,
      input,
      this.limit,
      (position) => `$${position}`,
      async (sql, values) => (await this.pool.query<RuntimeRow>(sql, values)).rows,
    );
  }
}

async function runInTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
