// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../../core/types.ts";
import type { OwnerId } from "../../../owner.ts";
import type { SecretVault } from "../../secrets/secret-vault.ts";
import type {
  ConnectionRequest,
  IConnectionRequestStore,
  PendingConnectionRequest,
} from "../connection-request-store.ts";
import type { MongoSession } from "./client.ts";

import { secretRecords } from "../../secrets/secret-records.ts";
import { matchesBrowserBinding } from "../connection-request-store.ts";
import { endMongoApprovals } from "./client-app-store.ts";
import { isDuplicateKey, text } from "./client.ts";
import { providerAccountId } from "./connection-store.ts";
import { MongoUnsupportedStorageError } from "./disabled-stores.ts";
import { connectionKey, initializeRetirement, lockRetirement } from "./retirement.ts";

const retentionMs = 86_400_000;

type SaasMethod = Exclude<keyof IConnectionRequestStore, "create" | "get" | "claim" | "fail" | "complete">;

/** Local authorization requests. The SaaS half of the contract belongs to a disabled group and refuses. */
export class MongoConnectionRequestStore implements Pick<
  IConnectionRequestStore,
  Exclude<keyof IConnectionRequestStore, SaasMethod>
> {
  private readonly mongo: MongoSession;
  private readonly vault: SecretVault;

  constructor(mongo: MongoSession, vault: SecretVault) {
    this.mongo = mongo;
    this.vault = vault;
  }

  async create(pending: PendingConnectionRequest): Promise<void> {
    const now = Date.parse(pending.createdAt);
    const value = await this.vault.sealFor(
      pending.owner,
      secretRecords.requestValue(pending.connectionRequestId),
      JSON.stringify(pending),
    );
    const key = connectionKey(pending.owner, pending.service, pending.connectionName);
    const lockId = JSON.stringify([key.owner, key.service]);
    const { requests, requestLocks } = this.mongo.collections;
    await initializeRetirement(this.mongo, key, pending.retirementGeneration);
    await this.ensureRequestLock(lockId);
    await this.mongo.transaction(async (session) => {
      if (!(await lockRetirement(this.mongo, key, pending.retirementGeneration, session))) return;
      // Serializes requests of one owner and service across names, so two starting together leave one pending.
      await requestLocks.updateOne({ _id: lockId }, { $set: { lock: crypto.randomUUID() } }, { session });
      await requests.deleteMany({ expires_at: { $lte: new Date(now - retentionMs).toISOString() } }, { session });
      await requests.updateMany(
        {
          owner: key.owner,
          service: key.service,
          phase: "pending",
          expires_at: { $gt: new Date(now).toISOString() },
        },
        {
          $set: {
            phase: "completed",
            status: "failed",
            error_code: "request_superseded",
            error_message: "A newer authorization request replaced this request.",
            value: null,
            updated_at: now,
          },
        },
        { session },
      );
      await requests.insertOne(
        {
          _id: text(pending.connectionRequestId),
          ...key,
          state: text(pending.state),
          phase: "pending",
          status: "initiated",
          value,
          app_id: null,
          error_code: null,
          error_message: null,
          expires_at: pending.expiresAt,
          created_at: now,
          updated_at: now,
        },
        { session },
      );
    });
  }

  async get(id: string, owner: OwnerId): Promise<ConnectionRequest | undefined> {
    const now = Date.now();
    const row = await this.mongo.collections.requests.findOne({
      _id: text(id),
      owner: text(owner),
      expires_at: { $gt: new Date(now - retentionMs).toISOString() },
    });
    if (!row) return undefined;
    return {
      connectionRequestId: row._id,
      service: row.service,
      status: row.status === "initiated" && Date.parse(row.expires_at) <= now ? "expired" : row.status,
      appId: row.app_id,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async claim(state: string, browserSecret?: string): Promise<PendingConnectionRequest | undefined> {
    const { requests } = this.mongo.collections;
    const claimable = { state: text(state), phase: "pending" as const, expires_at: { $gt: new Date().toISOString() } };
    const found = await requests.findOne(claimable);
    if (!found?.value) return undefined;
    const record = secretRecords.requestValue(found._id);
    const opened = await this.vault.openFor(found.owner as OwnerId, record, found.value);
    const pending = JSON.parse(opened) as PendingConnectionRequest;
    // A browser-bound request is left untouched without the matching secret.
    if (!matchesBrowserBinding(pending, browserSecret)) return undefined;
    const claimed = await requests.updateOne(claimable, { $set: { phase: "processing", updated_at: Date.now() } });
    return claimed.modifiedCount === 1 ? pending : undefined;
  }

  async fail(id: string, errorCode: string, errorMessage: string): Promise<void> {
    await this.mongo.collections.requests.updateOne(
      { _id: text(id), phase: "processing" },
      {
        $set: {
          phase: "completed",
          status: "failed",
          error_code: errorCode,
          error_message: errorMessage,
          value: null,
          updated_at: Date.now(),
        },
      },
    );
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
    signal?.throwIfAborted();
    const key = connectionKey(pending.owner, pending.service, pending.connectionName);
    const request = { _id: text(pending.connectionRequestId), owner: key.owner, phase: "processing" as const };
    const { connections, requests } = this.mongo.collections;
    return this.mongo.transaction(async (session) => {
      if (!(await lockRetirement(this.mongo, key, pending.retirementGeneration, session))) return undefined;
      if (!(await requests.findOne(request, { session }))) return undefined;
      const now = new Date();
      const fields = {
        revision,
        value,
        updated_at: now.toISOString(),
        provider_account_id: providerAccountId(credential),
      };
      if (pending.target) {
        const result = await connections.updateOne(
          { _id: text(id), owner: key.owner, revision: text(pending.target.revision) },
          { $set: fields },
          { session },
        );
        if (result.matchedCount === 0) return undefined;
      } else {
        // A connection already under this name fails the unique index, as the SQL primary key does.
        await connections.insertOne({ _id: id, ...key, ...fields }, { session });
      }
      await endMongoApprovals(this.mongo, id, credential, session);
      await requests.updateOne(
        request,
        { $set: { phase: "completed", status: "connected", app_id: id, value: null, updated_at: now.getTime() } },
        { session },
      );
      return id;
    });
  }

  private async ensureRequestLock(id: string): Promise<void> {
    try {
      await this.mongo.collections.requestLocks.updateOne({ _id: id }, { $setOnInsert: {} }, { upsert: true });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
}

/** The full contract: the local lifecycle above, and SaaS methods that refuse by name. */
export function createMongoConnectionRequestStore(mongo: MongoSession, vault: SecretVault): IConnectionRequestStore {
  const refuse = (name: SaasMethod) => (): Promise<never> =>
    Promise.reject(new MongoUnsupportedStorageError(`connectionRequestStore.${name}`));
  return Object.assign(new MongoConnectionRequestStore(mongo, vault), {
    createSaas: refuse("createSaas"),
    claimSaas: refuse("claimSaas"),
    saveSaasRequest: refuse("saveSaasRequest"),
    saveSaasCandidate: refuse("saveSaasCandidate"),
    releaseSaas: refuse("releaseSaas"),
    failSaas: refuse("failSaas"),
    getSaasReturnUri: refuse("getSaasReturnUri"),
    cancelSaas: refuse("cancelSaas"),
    expireSaas: refuse("expireSaas"),
    completeSaas: refuse("completeSaas"),
  });
}
