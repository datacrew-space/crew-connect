// Added for crew-connect. See NOTICE.md.
import type { StoredMarketplaceConfig } from "../../marketplace/marketplace-service.ts";
import type { OwnerId } from "../../owner.ts";
import type { ISecretCodec } from "../secrets/secret-codec-core.ts";
import type { SecretRecord } from "../secrets/secret-records.ts";
import type { RequestStatement } from "./connection-request-store.ts";
import type { RuntimeRow } from "./runtime-sql.ts";

import { secretContext, secretRecords } from "../secrets/secret-records.ts";
import { MemoryOwnerKeyStore, SecretVault } from "../secrets/secret-vault.ts";
import { parseJson, readString } from "./runtime-sql.ts";
import { queueSaasConnections, queueSaasRequests } from "./saas-project-store.ts";

/** Reads rows inside whatever keeps them still for the backend: a transaction, or stopped replicas. */
export type SqlRead = (statement: RequestStatement) => Promise<RuntimeRow[]>;

interface EncryptedColumn {
  table: string;
  column: string;
  keys: string[];
  record(row: RuntimeRow): SecretRecord;
}

/** The columns holding values sealed with their owner's key. Each table has an `owner` column. */
const ownedColumns: EncryptedColumn[] = [
  {
    table: "connections",
    column: "value",
    keys: ["id"],
    record: (row) => secretRecords.connection(readString(row, "service"), readString(row, "connection_name")),
  },
  {
    table: "connection_requests",
    column: "value",
    keys: ["id"],
    record: (row) => secretRecords.requestValue(readString(row, "id")),
  },
  {
    table: "connection_requests",
    column: "candidate_value",
    keys: ["id"],
    record: (row) => secretRecords.requestCandidate(readString(row, "id")),
  },
  {
    table: "connection_requests",
    column: "return_uri",
    keys: ["id"],
    record: (row) => secretRecords.requestReturnUri(readString(row, "id")),
  },
  {
    table: "oauth_states",
    column: "value",
    keys: ["state"],
    record: (row) => secretRecords.oauthState(readString(row, "state")),
  },
  {
    table: "trigger_subscriptions",
    column: "value",
    keys: ["id"],
    record: (row) => secretRecords.trigger(readString(row, "id")),
  },
  {
    table: "idempotency_records",
    column: "response_value",
    keys: ["owner", "key_hash"],
    record: (row) => secretRecords.idempotency(readString(row, "key_hash")),
  },
];

/** The columns holding values sealed with the service key. The Marketplace key sits inside JSON, apart. */
const serviceColumns: EncryptedColumn[] = [
  {
    table: "oauth_client_configs",
    column: "value",
    keys: ["service"],
    record: (row) => secretRecords.oauthClientConfig(readString(row, "service")),
  },
  {
    table: "managed_project",
    column: "value",
    keys: ["id"],
    record: (row) => secretRecords.saasProject(readString(row, "managed_project_id")),
  },
];

/**
 * The writes that move stored secrets to another service key; run them in one transaction. Between two keys only
 * the owners' keys and the service's own secrets are re-encrypted, and what owners stored stays as it is. Turning
 * encryption on or off rewrites everything.
 */
export async function planServiceKeyChange(
  read: SqlRead,
  current: ISecretCodec,
  next: ISecretCodec,
): Promise<RequestStatement[]> {
  // Voided like the links they carry, which the new key no longer verifies.
  const writes: RequestStatement[] = [{ sql: "delete from slack_sign_ins", values: [] }];
  if (!next.encrypted && (await read({ sql: "select id from managed_project", values: [] })).length) {
    throw new Error("SaaS project configuration requires encrypted storage.");
  }
  const keys = await read({ sql: "select owner, wrapped_key from owner_keys", values: [] });

  if (current.encrypted && next.encrypted) {
    for (const row of keys) {
      const context = secretContext(secretRecords.ownerKey(readString(row, "owner")));
      const wrapped = await next.encode(await current.decode(readString(row, "wrapped_key"), context), context);
      writes.push(writeOwnerKey(readString(row, "owner"), wrapped));
    }
  } else {
    const oldKeys = new MemoryOwnerKeyStore(
      keys.map((row) => [readString(row, "owner"), readString(row, "wrapped_key")]),
    );
    const newKeys = new MemoryOwnerKeyStore();
    writes.push(...(await rewriteOwned(read, new SecretVault(current, oldKeys), new SecretVault(next, newKeys))), {
      sql: "delete from owner_keys",
      values: [],
    });
    for (const [owner, wrapped] of newKeys.keys) {
      writes.push({
        sql: "insert into owner_keys (owner, wrapped_key, created_at) values (?, ?, ?)",
        values: [owner, wrapped, new Date().toISOString()],
      });
    }
  }

  for (const column of serviceColumns) {
    for (const row of await read(selectColumn(column))) {
      const context = secretContext(column.record(row));
      const value = await next.encode(await current.decode(readString(row, column.column), context), context);
      writes.push(writeColumn(column, row, value));
    }
  }
  const [marketplace] = await read({ sql: "select value from marketplace_config where id = 1", values: [] });
  if (marketplace) {
    const config = parseJson<StoredMarketplaceConfig>(readString(marketplace, "value"));
    const context = secretContext(secretRecords.marketplaceConfig());
    config.apiKeyEncrypted = await next.encode(await current.decode(config.apiKeyEncrypted, context), context);
    writes.push({ sql: "update marketplace_config set value = ? where id = 1", values: [JSON.stringify(config)] });
  }
  return writes;
}

/** The writes that give one owner a new key and re-encrypt what they stored. Empty for an owner with no key. */
export async function planOwnerKeyChange(
  read: SqlRead,
  codec: ISecretCodec,
  owner: OwnerId,
): Promise<RequestStatement[]> {
  if (!codec.encrypted) throw new Error("Replacing an owner's key requires OOMOL_CONNECT_ENCRYPTION_KEY.");
  const [key] = await read({ sql: "select wrapped_key from owner_keys where owner = ?", values: [owner] });
  if (!key) return [];
  const oldKeys = new MemoryOwnerKeyStore([[owner, readString(key, "wrapped_key")]]);
  const newKeys = new MemoryOwnerKeyStore();
  const writes = await rewriteOwned(read, new SecretVault(codec, oldKeys), new SecretVault(codec, newKeys), owner);
  // An owner who stored nothing any more still gets a new key, made by the next write.
  const wrapped = newKeys.keys.get(owner);
  writes.push(
    wrapped ? writeOwnerKey(owner, wrapped) : { sql: "delete from owner_keys where owner = ?", values: [owner] },
  );
  return writes;
}

/**
 * Removes an owner's key, what it sealed and their runtime tokens; run in one transaction. Run records are kept.
 * Retirement rows stay with a new generation, so a sign-in still in flight cannot publish.
 */
export function deleteOwnerStatements(owner: OwnerId): RequestStatement[] {
  return [
    queueSaasConnections("owner = ?", [owner]),
    queueSaasRequests("owner = ?", [owner]),
    {
      sql: "update connection_retirements set generation = ? where owner = ?",
      values: [crypto.randomUUID(), owner],
    },
    ...[
      "trigger_subscriptions",
      "connections",
      "oauth_states",
      "connection_requests",
      "idempotency_records",
      "runtime_tokens",
      "app_approvals",
      "owner_keys",
    ].map((table) => ({ sql: `delete from ${table} where owner = ?`, values: [owner] })),
  ];
}

async function rewriteOwned(
  read: SqlRead,
  current: SecretVault,
  next: SecretVault,
  only?: OwnerId,
): Promise<RequestStatement[]> {
  const writes: RequestStatement[] = [];
  for (const column of ownedColumns) {
    for (const row of await read(selectColumn(column, only))) {
      const owner = readString(row, "owner") as OwnerId;
      const record = column.record(row);
      const plaintext = await current.openFor(owner, record, readString(row, column.column));
      writes.push(writeColumn(column, row, await next.sealFor(owner, record, plaintext)));
    }
  }
  return writes;
}

function selectColumn(column: EncryptedColumn, owner?: OwnerId): RequestStatement {
  const filled = `select * from ${column.table} where ${column.column} is not null`;
  return owner === undefined ? { sql: filled, values: [] } : { sql: `${filled} and owner = ?`, values: [owner] };
}

function writeColumn(column: EncryptedColumn, row: RuntimeRow, value: string): RequestStatement {
  const match = column.keys.map((key) => `${key} = ?`).join(" and ");
  return {
    sql: `update ${column.table} set ${column.column} = ? where ${match}`,
    values: [value, ...column.keys.map((key) => row[key] as string | number)],
  };
}

function writeOwnerKey(owner: string, wrappedKey: string): RequestStatement {
  return { sql: "update owner_keys set wrapped_key = ? where owner = ?", values: [wrappedKey, owner] };
}
