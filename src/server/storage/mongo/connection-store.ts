// Added for crew-connect. See NOTICE.md.
import type { IConnectionStore, StoredConnection, StoredLocalConnection } from "../../../connection-store.ts";
import type { ResolvedCredential } from "../../../core/types.ts";
import type { OwnerId } from "../../../owner.ts";
import type { SecretVault } from "../../secrets/secret-vault.ts";
import type { ConnectionDocument, MongoSession } from "./client.ts";
import type { ClientSession, WithId } from "mongodb";

import { secretRecords } from "../../secrets/secret-records.ts";
import { endMongoApprovals } from "./client-app-store.ts";
import { isDuplicateKey, text } from "./client.ts";
import { connectionKey, initializeRetirement, lockRetirement } from "./retirement.ts";

export class MongoConnectionStore implements IConnectionStore {
  private readonly mongo: MongoSession;
  private readonly vault: SecretVault;

  constructor(mongo: MongoSession, vault: SecretVault) {
    this.mongo = mongo;
    this.vault = vault;
  }

  async get(owner: OwnerId, service: string, connectionName: string): Promise<StoredConnection | undefined> {
    const row = await this.mongo.collections.connections.findOne(connectionKey(owner, service, connectionName));
    return row ? this.read(row) : undefined;
  }

  async list(owner: OwnerId): Promise<StoredConnection[]> {
    const rows = await this.mongo.collections.connections
      .find({ owner: text(owner) })
      .sort({ service: 1, connection_name: 1 })
      .toArray();
    return Promise.all(rows.map((row) => this.read(row)));
  }

  getRetirementGeneration(owner: OwnerId, service: string, connectionName: string): Promise<string> {
    return initializeRetirement(this.mongo, connectionKey(owner, service, connectionName), crypto.randomUUID());
  }

  async set(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
  ): Promise<StoredLocalConnection> {
    const value = await this.seal(owner, service, connectionName, credential);
    const write = (): Promise<StoredLocalConnection> =>
      this.mongo.transaction((session) => this.upsert(owner, service, connectionName, credential, value, session));
    try {
      return await write();
    } catch (error) {
      // Another write inserted the name first. A second attempt updates its row.
      if (!isDuplicateKey(error)) throw error;
      return write();
    }
  }

  async setIfCurrentGeneration(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ): Promise<StoredLocalConnection | undefined> {
    const key = connectionKey(owner, service, connectionName);
    const value = await this.seal(owner, service, connectionName, credential);
    return this.mongo.transaction(async (session) => {
      if (!(await lockRetirement(this.mongo, key, retirementGeneration, session))) return undefined;
      return this.upsert(owner, service, connectionName, credential, value, session);
    });
  }

  /** One atomic document update: the revision in the filter is what makes a losing refresh write nothing. */
  async updateCredential(input: StoredLocalConnection, refresh = false): Promise<boolean> {
    const value = await this.seal(input.owner, input.service, input.connectionName, input.credential);
    return this.mongo.transaction(async (session) => {
      const result = await this.mongo.collections.connections.updateOne(
        {
          _id: text(input.id),
          ...connectionKey(input.owner, input.service, input.connectionName),
          revision: text(input.revision),
        },
        {
          $set: {
            revision: crypto.randomUUID(),
            value,
            updated_at: new Date().toISOString(),
            provider_account_id: providerAccountId(input.credential),
          },
        },
        { session },
      );
      // A token refresh keeps the account, so it ends nothing.
      if (result.matchedCount === 1 && !refresh) {
        await endMongoApprovals(this.mongo, input.id, input.credential, session);
      }
      return result.matchedCount === 1;
    });
  }

  async delete(owner: OwnerId, service: string, connectionName: string): Promise<void> {
    const key = connectionKey(owner, service, connectionName);
    await initializeRetirement(this.mongo, key, crypto.randomUUID());
    const generation = crypto.randomUUID();
    const { connections, retirements, states, requests } = this.mongo.collections;
    await this.mongo.transaction(async (session) => {
      // Changing the generation first makes every publication still fenced on the old one conflict and lose.
      await retirements.updateOne(key, { $set: { generation } }, { session });
      const removed = await connections.findOneAndDelete(key, { session });
      if (removed) await this.mongo.collections.appApprovals.deleteMany({ connection_id: removed._id }, { session });
      await states.deleteMany(key, { session });
      await requests.updateMany(
        { ...key, phase: { $in: ["pending", "processing"] } },
        {
          $set: {
            phase: "completed",
            status: "failed",
            error_code: "connection_retired",
            error_message: "The connection was disconnected during authorization.",
            value: null,
            updated_at: Date.now(),
          },
        },
        { session },
      );
    });
  }

  private seal(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
  ): Promise<string> {
    return this.vault.sealFor(owner, secretRecords.connection(service, connectionName), JSON.stringify(credential));
  }

  private async upsert(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    value: string,
    session: ClientSession,
  ): Promise<StoredLocalConnection> {
    const row = await this.mongo.collections.connections.findOneAndUpdate(
      connectionKey(owner, service, connectionName),
      {
        $set: {
          revision: crypto.randomUUID(),
          value,
          updated_at: new Date().toISOString(),
          provider_account_id: providerAccountId(credential),
        },
        $setOnInsert: { _id: crypto.randomUUID() },
      },
      { upsert: true, returnDocument: "after", session },
    );
    if (!row) throw new Error("Connection upsert did not return the stored row.");
    await endMongoApprovals(this.mongo, row._id, credential, session);
    return { owner, id: row._id, revision: row.revision, service, connectionName, credential };
  }

  private async read(row: WithId<ConnectionDocument>): Promise<StoredConnection> {
    return {
      owner: row.owner as OwnerId,
      id: row._id,
      revision: row.revision,
      service: row.service,
      connectionName: row.connection_name,
      credential: JSON.parse(
        await this.vault.openFor(
          row.owner as OwnerId,
          secretRecords.connection(row.service, row.connection_name),
          row.value,
        ),
      ) as ResolvedCredential,
    };
  }
}

export function providerAccountId(credential: ResolvedCredential): string | null {
  return credential.authType !== "no_auth" && credential.metadata.providerAccountVerified === true
    ? (credential.profile.accountId ?? null)
    : null;
}
