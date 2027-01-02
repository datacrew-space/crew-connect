// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { IConnectionStore, StoredConnection, StoredLocalConnection } from "../../connection-store.ts";
import type { ResolvedCredential } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { SecretVault } from "../secrets/secret-vault.ts";
import type { RequestTransaction } from "./connection-request-store.ts";
import type { RuntimeRow } from "./runtime-sql.ts";

import { HttpRequestError } from "../api/http-utils.ts";
import { secretRecords } from "../secrets/secret-records.ts";
import { endApprovals, endOrphanedApprovals } from "./client-app-store.ts";
import { initializeRetirement, lockRetirement, retirementMatches } from "./connection-retirement.ts";
import { queueSaasConnections, readSaasConnection } from "./saas-project-store.ts";

/** Connection writes share the request transaction so replacing/deleting remote references cannot lose cleanup work. */
export class SqlConnectionStore implements IConnectionStore {
  private readonly transaction: RequestTransaction;
  private readonly vault: SecretVault;

  constructor(transaction: RequestTransaction, vault: SecretVault) {
    this.transaction = transaction;
    this.vault = vault;
  }

  private async read(row: RuntimeRow): Promise<StoredConnection> {
    if (row.source === "saas") return readSaasConnection(row, this.vault);
    return {
      owner: row.owner as OwnerId,
      id: row.id as string,
      revision: row.revision as string,
      service: row.service as string,
      connectionName: row.connection_name as string,
      credential: JSON.parse(
        await this.vault.openFor(
          row.owner as OwnerId,
          secretRecords.connection(row.service as string, row.connection_name as string),
          row.value as string,
        ),
      ) as ResolvedCredential,
    };
  }

  async get(owner: OwnerId, service: string, connectionName: string): Promise<StoredConnection | undefined> {
    const [[row]] = await this.transaction([
      {
        sql: "select * from connections where owner = ? and service = ? and connection_name = ?",
        values: [owner, service, connectionName],
      },
    ]);
    return row ? this.read(row) : undefined;
  }

  async list(owner: OwnerId): Promise<StoredConnection[]> {
    const [rows] = await this.transaction([
      { sql: "select * from connections where owner = ? order by service, connection_name", values: [owner] },
    ]);
    return Promise.all(rows.map((row) => this.read(row)));
  }

  async getRetirementGeneration(owner: OwnerId, service: string, connectionName: string): Promise<string> {
    const [, [row]] = await this.transaction([
      initializeRetirement(owner, service, connectionName, crypto.randomUUID()),
      {
        sql: "select generation from connection_retirements where owner = ? and service = ? and connection_name = ?",
        values: [owner, service, connectionName],
      },
    ]);
    return row.generation as string;
  }

  async set(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
  ): Promise<StoredLocalConnection> {
    const stored = await this.writeCredential(owner, service, connectionName, credential);
    if (!stored) throw new Error("Connection upsert did not return the stored row.");
    return stored;
  }

  async setIfCurrentGeneration(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ): Promise<StoredLocalConnection | undefined> {
    return this.writeCredential(owner, service, connectionName, credential, retirementGeneration);
  }

  private async writeCredential(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration?: string,
  ): Promise<StoredLocalConnection | undefined> {
    const fence =
      retirementGeneration === undefined
        ? { sql: "1 = 1", values: [] }
        : retirementMatches(owner, service, connectionName, retirementGeneration);
    const nextRevision = crypto.randomUUID();
    const value = await this.vault.sealFor(
      owner,
      secretRecords.connection(service, connectionName),
      JSON.stringify(credential),
    );
    const [[accepted], , , [row]] = await this.transaction([
      retirementGeneration === undefined
        ? { sql: "select 1", values: [] }
        : lockRetirement(owner, service, connectionName, retirementGeneration),
      {
        sql: "update connections set revision = revision where owner = ? and service = ? and connection_name = ?",
        values: [owner, service, connectionName],
      },
      queueSaasConnections(`owner = ? and service = ? and connection_name = ? and ${fence.sql}`, [
        owner,
        service,
        connectionName,
        ...fence.values,
      ]),
      {
        sql: `insert into connections (owner, id, revision, service, connection_name, value, updated_at, provider_account_id)
          select ?, ?, ?, ?, ?, ?, ?, ? where ${fence.sql} on conflict (owner, service, connection_name) do update set
          revision = excluded.revision, value = excluded.value, updated_at = excluded.updated_at,
          source = 'local', managed_project_id = null, provider_config_id = null, external_user_id = null,
          remote_account_id = null, local_request_id = null, provider_account_id = excluded.provider_account_id
          where not exists (select 1 from trigger_subscriptions where connection_id = connections.id and mode <> 'resource-set' and status in ('active', 'deleting'))
          or (connections.provider_account_id is not null and connections.provider_account_id = excluded.provider_account_id) returning id, revision`,
        values: [
          owner,
          crypto.randomUUID(),
          nextRevision,
          service,
          connectionName,
          value,
          new Date().toISOString(),
          credential.authType !== "no_auth" && credential.metadata.providerAccountVerified === true
            ? credential.profile.accountId
            : null,
          ...fence.values,
        ],
      },
      endApprovals(owner, nextRevision, credential),
    ]);
    if (!accepted) return undefined;
    if (!row)
      throw new HttpRequestError(
        "connection_has_subscriptions",
        "Cancel or abandon remote Trigger subscriptions before replacing this connection.",
        409,
      );
    return { owner, id: row.id as string, revision: row.revision as string, service, connectionName, credential };
  }

  async updateCredential(input: StoredLocalConnection, refresh = false): Promise<boolean> {
    const value = await this.vault.sealFor(
      input.owner,
      secretRecords.connection(input.service, input.connectionName),
      JSON.stringify(input.credential),
    );
    const nextRevision = crypto.randomUUID();
    const [, [row]] = await this.transaction([
      { sql: "update connections set revision = revision where id = ?", values: [input.id] },
      {
        sql: `update connections set revision = ?, value = ?, updated_at = ?, provider_account_id = ?
        where owner = ? and service = ? and connection_name = ? and id = ? and revision = ? and source = 'local'
        and (? = 1 or not exists (select 1 from trigger_subscriptions where connection_id = connections.id and mode <> 'resource-set' and status in ('active', 'deleting'))
        or (provider_account_id is not null and provider_account_id = ?)) returning id`,
        values: [
          nextRevision,
          value,
          new Date().toISOString(),
          input.credential.authType !== "no_auth" && input.credential.metadata.providerAccountVerified === true
            ? input.credential.profile.accountId
            : null,
          input.owner,
          input.service,
          input.connectionName,
          input.id,
          input.revision,
          refresh ? 1 : 0,
          input.credential.authType !== "no_auth" && input.credential.metadata.providerAccountVerified === true
            ? input.credential.profile.accountId
            : null,
        ],
      },
      // A token refresh keeps the account, so it ends nothing.
      ...(refresh ? [] : [endApprovals(input.owner, nextRevision, input.credential)]),
    ]);
    return row !== undefined;
  }

  async delete(owner: OwnerId, service: string, connectionName: string): Promise<void> {
    const match = "owner = ? and service = ? and connection_name = ?";
    const key = [owner, service, connectionName];
    const retired = `not exists (select 1 from connections where ${match})`;
    const results = await this.transaction([
      initializeRetirement(owner, service, connectionName, crypto.randomUUID()),
      { sql: `update connection_retirements set generation = generation where ${match}`, values: key },
      { sql: `update connections set revision = revision where ${match}`, values: key },
      queueSaasConnections(match, key),
      {
        sql: `delete from connections where ${match} and not exists
        (select 1 from trigger_subscriptions where connection_id = connections.id and mode <> 'resource-set' and status in ('active', 'deleting'))`,
        values: key,
      },
      {
        sql: `update connection_retirements set generation = ? where ${match} and ${retired}`,
        values: [crypto.randomUUID(), ...key, ...key],
      },
      { sql: `delete from oauth_states where ${match} and ${retired}`, values: [...key, ...key] },
      {
        sql: `update connection_requests set phase = 'completed', status = 'failed', error_code = 'connection_retired',
          error_message = 'The connection was disconnected during authorization.', value = null, updated_at = ?
          where kind = 'local' and ${match} and phase in ('pending', 'processing') and ${retired}`,
        values: [Date.now(), ...key, ...key],
      },
      endOrphanedApprovals(owner),
      { sql: `select id from connections where ${match}`, values: key },
    ]);
    if (results.at(-1)![0])
      throw new HttpRequestError(
        "connection_has_subscriptions",
        "Cancel or abandon remote Trigger subscriptions before disconnecting this connection.",
        409,
      );
  }
}
