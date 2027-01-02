// Added for crew-connect. See NOTICE.md.
import type { IConnectionStore } from "../../../connection-store.ts";
import type { TokenPolicy } from "../../../core/action-policy.ts";
import type { RuntimeLogger } from "../../../core/types.ts";
import type { IMarketplaceStore } from "../../../marketplace/marketplace-service.ts";
import type { IOAuthClientConfigStore, OAuthClientConfig } from "../../../oauth/oauth-client-config-service.ts";
import type { IOAuthStateStore } from "../../../oauth/oauth-flow-service.ts";
import type { OwnerId } from "../../../owner.ts";
import type { TriggerStore } from "../../../triggers/store.ts";
import type { ISecretCodec } from "../../secrets/secret-codec-core.ts";
import type { SecretRecord } from "../../secrets/secret-records.ts";
import type { IClientAppStore } from "../client-app-store.ts";
import type { IConnectionRequestStore } from "../connection-request-store.ts";
import type {
  CompleteIdempotencyInput,
  IdempotencyClaimInput,
  IdempotencyClaimResult,
  IIdempotencyStore,
} from "../idempotency-store.ts";
import type { RuntimeDatabase } from "../runtime-database.ts";
import type { IRuntimePolicyStore, RuntimePolicyRecord } from "../runtime-policy-store.ts";
import type { IRunLogStore, RunLog, RunLogListInput, RunLogPage, RunLogWriteResult } from "../runtime-store.ts";
import type { IRuntimeTokenStore, RuntimeTokenRecord } from "../runtime-token-service.ts";
import type { ISaasProjectStore } from "../saas-project-store.ts";
import type { ISlackPersonStore } from "../slack-person-store.ts";
import type { ISlackSignInStore } from "../slack-sign-in-store.ts";
import type { ISpentLinkStore } from "../spent-link-store.ts";
import type { IdempotencyDocument, MongoTimeouts, RunDocument, RuntimeTokenDocument } from "./client.ts";
import type { ClientSession, Collection, Document, Filter } from "mongodb";

import { MongoError } from "mongodb";
import { parseRuntimeActionHttpResult } from "../../api/runtime-api.ts";
import { PlainTextSecretCodec } from "../../secrets/secret-codec-core.ts";
import { secretContext, secretRecords } from "../../secrets/secret-records.ts";
import { MemoryOwnerKeyStore, SecretVault } from "../../secrets/secret-vault.ts";
import { parseJson, readRunLogRow, readRuntimePolicyRow, readRuntimeTokenRow } from "../runtime-sql.ts";
import { decodeRunLogCursor, DEFAULT_RUN_LIMIT, encodeRunLogCursor } from "../runtime-store.ts";
import { MongoClientAppStore } from "./client-app-store.ts";
import { isDuplicateKey, MongoSession, text } from "./client.ts";
import { createMongoConnectionRequestStore } from "./connection-request-store.ts";
import { MongoConnectionStore } from "./connection-store.ts";
import { refusingStore } from "./disabled-stores.ts";
import { MongoOAuthStateStore } from "./oauth-state-store.ts";
import { MongoOwnerKeyStore } from "./owner-key-store.ts";
import { MongoSlackPersonStore, MongoSlackSignInStore, MongoSpentLinkStore } from "./private-link-stores.ts";

export interface MongoRuntimeDatabaseOptions extends MongoTimeouts {
  logger?: RuntimeLogger;
  runLimit?: number;
  secretCodec?: ISecretCodec;
}

export class MongoRuntimeDatabase implements RuntimeDatabase {
  readonly withoutDisabledGroups = true;
  readonly saasProjectStore: ISaasProjectStore = refusingStore("saasProjectStore");
  readonly triggerStore: TriggerStore = refusingStore("triggerStore");
  readonly marketplaceStore: IMarketplaceStore = refusingStore("marketplaceStore");
  readonly connectionRequestStore: IConnectionRequestStore;
  readonly connectionStore: IConnectionStore;
  readonly oauthClientConfigStore: IOAuthClientConfigStore;
  readonly oauthStateStore: IOAuthStateStore;
  readonly slackPersonStore: ISlackPersonStore;
  readonly spentLinkStore: ISpentLinkStore;
  readonly slackSignInStore: ISlackSignInStore;
  readonly clientAppStore: IClientAppStore;
  readonly runtimeTokenStore: IRuntimeTokenStore;
  readonly runtimePolicyStore: IRuntimePolicyStore;
  readonly runLogStore: IRunLogStore;
  readonly idempotencyStore: IIdempotencyStore;

  private readonly mongo: MongoSession;
  private readonly secretCodec: ISecretCodec;

  private constructor(mongo: MongoSession, options: MongoRuntimeDatabaseOptions) {
    const codec = options.secretCodec ?? new PlainTextSecretCodec();
    this.mongo = mongo;
    this.secretCodec = codec;
    const vault = new SecretVault(codec, new MongoOwnerKeyStore(mongo));
    this.connectionStore = new MongoConnectionStore(mongo, vault);
    this.connectionRequestStore = createMongoConnectionRequestStore(mongo, vault);
    this.oauthStateStore = new MongoOAuthStateStore(mongo, vault);
    this.slackPersonStore = new MongoSlackPersonStore(mongo);
    this.spentLinkStore = new MongoSpentLinkStore(mongo);
    this.slackSignInStore = new MongoSlackSignInStore(mongo);
    this.clientAppStore = new MongoClientAppStore(mongo);
    this.oauthClientConfigStore = new MongoOAuthClientConfigStore(mongo, codec);
    this.runtimeTokenStore = new MongoRuntimeTokenStore(mongo.collections.tokens);
    this.runtimePolicyStore = new MongoRuntimePolicyStore(mongo);
    this.runLogStore = new MongoRunLogStore(mongo.collections.runs, options.runLimit ?? DEFAULT_RUN_LIMIT);
    this.idempotencyStore = new MongoIdempotencyStore(mongo.collections.idempotency, vault);
  }

  static async open(url: string, options: MongoRuntimeDatabaseOptions = {}): Promise<MongoRuntimeDatabase> {
    const mongo = await MongoSession.connect(url, options);
    try {
      await mongo.prepare();
    } catch (error) {
      await mongo.close();
      throw error;
    }
    return new MongoRuntimeDatabase(mongo, options);
  }

  async close(): Promise<void> {
    await this.mongo.close();
  }

  async resetRuntimeData(): Promise<void> {
    const c = this.mongo.collections;
    const emptied: Collection<Document>[] = [
      c.connections,
      c.clientConfigs,
      c.states,
      c.requests,
      c.tokens,
      c.policy,
      c.runs,
      c.idempotency,
      c.slackPeople,
      c.slackSignIns,
      c.clientApps,
      c.appApprovals,
      c.ownerKeys,
    ] as unknown as Collection<Document>[];
    const generation = crypto.randomUUID();
    await this.mongo.transaction(async (session) => {
      await c.retirements.updateMany({}, { $set: { generation } }, { session });
      for (const collection of emptied) await collection.deleteMany({}, { session });
    });
  }

  /**
   * Move stored secrets to another service key in one transaction: all move or none do. Between two keys only the
   * owners' keys and the service's own secrets are re-encrypted, and what owners stored stays as it is. Turning
   * encryption on or off rewrites everything. Stop other servers first, since a running one keeps the old key.
   */
  async rotateSecretCodec(nextSecretCodec: ISecretCodec): Promise<void> {
    const c = this.mongo.collections;
    await this.mongo.transaction(async (session) => {
      const keys = await c.ownerKeys.find({}, { session }).toArray();
      if (this.secretCodec.encrypted && nextSecretCodec.encrypted) {
        for (const row of keys) {
          const context = secretContext(secretRecords.ownerKey(row._id));
          const wrapped = await this.recode(row.wrapped_key, context, nextSecretCodec);
          await c.ownerKeys.updateOne({ _id: row._id }, { $set: { wrapped_key: wrapped } }, { session });
        }
      } else {
        const oldKeys = new MemoryOwnerKeyStore(keys.map((row) => [row._id, row.wrapped_key]));
        const newKeys = new MemoryOwnerKeyStore();
        const next = new SecretVault(nextSecretCodec, newKeys);
        await this.rewriteOwned(new SecretVault(this.secretCodec, oldKeys), next, session);
        await c.ownerKeys.deleteMany({}, { session });
        for (const [owner, wrapped] of newKeys.keys) {
          await c.ownerKeys.insertOne(
            { _id: owner, wrapped_key: wrapped, created_at: new Date().toISOString() },
            { session },
          );
        }
      }
      for (const row of await c.clientConfigs.find({}, { session }).toArray()) {
        const context = secretContext(secretRecords.oauthClientConfig(row._id));
        const value = await this.recode(row.value, context, nextSecretCodec);
        await c.clientConfigs.updateOne({ _id: row._id }, { $set: { value } }, { session });
      }
      // Voided like the links they carry, which the new key no longer verifies.
      await c.slackSignIns.deleteMany({}, { session });
    });
  }

  /** Give one owner a new key. False when the owner has none. Stop other servers first. */
  async rotateOwnerKey(owner: OwnerId): Promise<boolean> {
    if (!this.secretCodec.encrypted) {
      throw new Error("Replacing an owner's key requires OOMOL_CONNECT_ENCRYPTION_KEY.");
    }
    const { ownerKeys } = this.mongo.collections;
    return this.mongo.transaction(async (session) => {
      const key = await ownerKeys.findOne({ _id: text(owner) }, { session });
      if (!key) return false;
      const oldKeys = new MemoryOwnerKeyStore([[owner, key.wrapped_key]]);
      const newKeys = new MemoryOwnerKeyStore();
      const next = new SecretVault(this.secretCodec, newKeys);
      await this.rewriteOwned(new SecretVault(this.secretCodec, oldKeys), next, session, owner);
      const wrapped = newKeys.keys.get(owner);
      if (wrapped) await ownerKeys.updateOne({ _id: key._id }, { $set: { wrapped_key: wrapped } }, { session });
      // An owner who stored nothing any more still gets a new key, made by the next write.
      else await ownerKeys.deleteOne({ _id: key._id }, { session });
      return true;
    });
  }

  /**
   * Remove an owner's key, what it sealed and their runtime tokens. Run records are kept. Retirement rows stay with
   * a new generation, so a sign-in still in flight cannot publish.
   */
  async deleteOwner(owner: OwnerId): Promise<void> {
    const c = this.mongo.collections;
    const match = { owner: text(owner) };
    const generation = crypto.randomUUID();
    await this.mongo.transaction(async (session) => {
      await c.retirements.updateMany(match, { $set: { generation } }, { session });
      await c.connections.deleteMany(match, { session });
      await c.states.deleteMany(match, { session });
      await c.requests.deleteMany(match, { session });
      await c.idempotency.deleteMany(match, { session });
      await c.tokens.deleteMany(match, { session });
      await c.appApprovals.deleteMany(match, { session });
      await c.ownerKeys.deleteOne({ _id: text(owner) }, { session });
    });
  }

  private async recode(stored: string, context: string, next: ISecretCodec): Promise<string> {
    return next.encode(await this.secretCodec.decode(stored, context), context);
  }

  /** Every value sealed with an owner's key, of one owner or of all. */
  private async rewriteOwned(
    current: SecretVault,
    next: SecretVault,
    session: ClientSession,
    only?: OwnerId,
  ): Promise<void> {
    const c = this.mongo.collections;
    const match = only === undefined ? {} : { owner: text(only) };
    const rewrite = async <T extends Document>(
      collection: Collection<T>,
      field: string,
      record: (row: Document) => SecretRecord,
    ): Promise<void> => {
      const documents = collection as unknown as Collection<Document>;
      const filled = { ...match, [field]: { $type: "string" } };
      for (const row of await documents.find(filled, { session }).toArray()) {
        const owner = row.owner as OwnerId;
        const plaintext = await current.openFor(owner, record(row), row[field] as string);
        const value = await next.sealFor(owner, record(row), plaintext);
        await documents.updateOne({ _id: row._id }, { $set: { [field]: value } }, { session });
      }
    };
    await rewrite(c.connections, "value", (row) =>
      secretRecords.connection(row.service as string, row.connection_name as string),
    );
    await rewrite(c.requests, "value", (row) => secretRecords.requestValue(String(row._id)));
    await rewrite(c.states, "value", (row) => secretRecords.oauthState(String(row._id)));
    await rewrite(c.idempotency, "response_value", (row) => secretRecords.idempotency(row.key_hash as string));
  }
}

class MongoOAuthClientConfigStore implements IOAuthClientConfigStore {
  private readonly mongo: MongoSession;
  private readonly secretCodec: ISecretCodec;

  constructor(mongo: MongoSession, secretCodec: ISecretCodec) {
    this.mongo = mongo;
    this.secretCodec = secretCodec;
  }

  async get(service: string): Promise<OAuthClientConfig | undefined> {
    const row = await this.mongo.collections.clientConfigs.findOne({ _id: text(service) });
    if (!row) return undefined;
    const context = secretContext(secretRecords.oauthClientConfig(service));
    return parseJson<OAuthClientConfig>(await this.secretCodec.decode(row.value, context));
  }

  async set(config: OAuthClientConfig): Promise<void> {
    const context = secretContext(secretRecords.oauthClientConfig(config.service));
    const value = await this.secretCodec.encode(JSON.stringify(config), context);
    await this.mongo.collections.clientConfigs.updateOne(
      { _id: text(config.service) },
      { $set: { value, updated_at: new Date().toISOString() } },
      { upsert: true },
    );
  }

  async delete(service: string): Promise<void> {
    await this.mongo.collections.clientConfigs.deleteOne({ _id: text(service) });
  }

  async list(): Promise<OAuthClientConfig[]> {
    const rows = await this.mongo.collections.clientConfigs.find().sort({ _id: 1 }).toArray();
    return Promise.all(
      rows.map(async (row) => {
        const context = secretContext(secretRecords.oauthClientConfig(row._id));
        return parseJson<OAuthClientConfig>(await this.secretCodec.decode(row.value, context));
      }),
    );
  }
}

class MongoRuntimeTokenStore implements IRuntimeTokenStore {
  private readonly tokens: Collection<RuntimeTokenDocument>;

  constructor(tokens: Collection<RuntimeTokenDocument>) {
    this.tokens = tokens;
  }

  async add(record: RuntimeTokenRecord): Promise<void> {
    await this.tokens.insertOne({
      _id: text(record.id),
      id: record.id,
      owner: text(record.owner),
      name: record.name,
      token_hash: text(record.tokenHash),
      ...policyFields(record),
      created_at: record.createdAt,
      last_used_at: record.lastUsedAt ?? null,
    });
  }

  async list(): Promise<RuntimeTokenRecord[]> {
    const rows = await this.tokens.find().sort({ created_at: -1, _id: -1 }).toArray();
    return rows.map((row) => readRuntimeTokenRow({ ...row }));
  }

  async findByHash(tokenHash: string): Promise<RuntimeTokenRecord | undefined> {
    const row = await this.tokens.findOne({ token_hash: text(tokenHash) });
    return row ? readRuntimeTokenRow({ ...row }) : undefined;
  }

  async updatePolicy(id: string, policy: TokenPolicy): Promise<RuntimeTokenRecord | undefined> {
    const row = await this.tokens.findOneAndUpdate(
      { _id: text(id) },
      { $set: policyFields(policy) },
      { returnDocument: "after" },
    );
    return row ? readRuntimeTokenRow({ ...row }) : undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const result = await this.tokens.deleteOne({ _id: text(id) });
    return result.deletedCount > 0;
  }

  async markUsed(id: string, usedAt: string): Promise<void> {
    await this.tokens.updateOne({ _id: text(id) }, { $set: { last_used_at: usedAt } });
  }
}

function policyFields(
  policy: TokenPolicy,
): Pick<
  RuntimeTokenDocument,
  "allowed_actions" | "blocked_actions" | "allowed_proxies" | "allowed_connections" | "allowed_triggers"
> {
  return {
    allowed_actions: JSON.stringify(policy.allowedActions),
    blocked_actions: JSON.stringify(policy.blockedActions),
    allowed_proxies: JSON.stringify(policy.allowedProxies),
    allowed_connections: JSON.stringify(policy.allowedConnections ?? []),
    allowed_triggers: JSON.stringify(policy.allowedTriggers ?? []),
  };
}

class MongoRuntimePolicyStore implements IRuntimePolicyStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async get(): Promise<RuntimePolicyRecord | undefined> {
    const row = await this.mongo.collections.policy.findOne({ _id: "policy" });
    return row ? readRuntimePolicyRow({ ...row }) : undefined;
  }

  async set(record: RuntimePolicyRecord): Promise<void> {
    await this.mongo.collections.policy.updateOne(
      { _id: "policy" },
      { $set: { value: JSON.stringify(record.rules), updated_at: record.updatedAt } },
      { upsert: true },
    );
  }
}

const claimAttempts = 5;

class MongoIdempotencyStore implements IIdempotencyStore {
  private readonly records: Collection<IdempotencyDocument>;
  private readonly vault: SecretVault;

  constructor(records: Collection<IdempotencyDocument>, vault: SecretVault) {
    this.records = records;
    this.vault = vault;
  }

  /** The unique index picks the one winner. A transaction cannot, because a duplicate key aborts it. */
  async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimResult> {
    const key = { owner: text(input.owner), key_hash: text(input.keyHash) };
    await this.records.deleteMany({ expires_at: { $lte: text(input.now) } });
    for (let attempt = 0; attempt < claimAttempts; attempt++) {
      try {
        await this.records.insertOne({
          ...key,
          claim_id: input.claimId,
          request_hash: input.requestHash,
          state: "in_progress",
          response_value: null,
          created_at: input.now,
          expires_at: input.expiresAt,
        });
        return { kind: "acquired" };
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
      }
      const existing = await this.records.findOne(key);
      // Removed between the insert and the read: claim it again.
      if (!existing) continue;
      if (existing.request_hash !== input.requestHash) return { kind: "conflict" };
      if (existing.state === "in_progress" || existing.response_value === null) return { kind: "in_progress" };
      const record = secretRecords.idempotency(input.keyHash);
      const response = await this.vault.openFor(input.owner, record, existing.response_value);
      return { kind: "completed", response: parseRuntimeActionHttpResult(parseJson(response)) };
    }
    throw new Error("The idempotency key changed too often to be claimed.");
  }

  async complete(input: CompleteIdempotencyInput): Promise<boolean> {
    const record = secretRecords.idempotency(input.keyHash);
    const value = await this.vault.sealFor(input.owner, record, JSON.stringify(input.response));
    const result = await this.records.updateOne(
      {
        owner: text(input.owner),
        key_hash: text(input.keyHash),
        claim_id: text(input.claimId),
        request_hash: text(input.requestHash),
        state: "in_progress",
      },
      { $set: { state: "completed", response_value: value, expires_at: input.expiresAt } },
    );
    return result.matchedCount > 0;
  }
}

class MongoRunLogStore implements IRunLogStore {
  private readonly runs: Collection<RunDocument>;
  private readonly limit: number;

  constructor(runs: Collection<RunDocument>, limit: number) {
    this.runs = runs;
    this.limit = limit;
  }

  async add(run: RunLog): Promise<RunLogWriteResult> {
    const owner = text(run.owner);
    await this.runs.updateOne(
      // An id another owner holds matches nothing here, so the insert fails on `_id` instead of overwriting.
      { _id: text(run.id), owner },
      {
        $set: {
          service: run.service,
          action_id: run.actionId,
          caller: run.caller,
          started_at: run.startedAt,
          completed_at: run.completedAt,
          ok: run.ok,
          value: JSON.stringify(run),
        },
      },
      { upsert: true },
    );

    try {
      const excess = await this.runs
        .find({ owner }, { projection: { _id: 1 } })
        .sort({ started_at: -1, _id: -1 })
        .skip(this.limit)
        .toArray();
      if (excess.length) await this.runs.deleteMany({ owner, _id: { $in: excess.map((row) => row._id) } });
      return { retentionApplied: true };
    } catch (error) {
      if (!(error instanceof MongoError)) throw error;
      return { retentionApplied: false };
    }
  }

  async get(owner: OwnerId, id: string): Promise<RunLog | undefined> {
    const row = await this.runs.findOne({ _id: text(id), owner: text(owner) });
    return row ? readRunLogRow({ ...row }) : undefined;
  }

  async list(owner: OwnerId, input: RunLogListInput = {}): Promise<RunLogPage> {
    const limit = Math.max(1, Math.min(input.limit ?? this.limit, this.limit));
    const cursor = decodeRunLogCursor(input.cursor);
    const filter: Filter<RunDocument> = { owner: text(owner) };
    if (cursor) {
      filter.$or = [
        { started_at: { $lt: cursor.startedAt } },
        { started_at: cursor.startedAt, _id: { $lt: cursor.id } },
      ];
    }
    if (input.service) filter.service = text(input.service);
    if (input.actionId) filter.action_id = text(input.actionId);
    if (input.caller) filter.caller = text(input.caller);
    if (input.ok !== undefined) filter.ok = input.ok === true;

    const rows = await this.runs
      .find(filter)
      .sort({ started_at: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const items = rows.slice(0, limit).map((row) => readRunLogRow({ ...row }));
    return {
      items,
      nextCursor: rows.length > limit && items.length > 0 ? encodeRunLogCursor(items[items.length - 1]) : undefined,
    };
  }
}
