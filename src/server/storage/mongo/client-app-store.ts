// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../../core/types.ts";
import type { OwnerId } from "../../../owner.ts";
import type { AppApproval, ClientApp, IClientAppStore } from "../client-app-store.ts";
import type { AppApprovalDocument, ClientAppDocument, MongoSession } from "./client.ts";
import type { ClientSession, Filter, WithId } from "mongodb";

import { verifiedAccountId } from "../client-app-store.ts";
import { text } from "./client.ts";

/** The MongoDB half of `endApprovals`: run in the transaction that stored `credential` on the connection. */
export async function endMongoApprovals(
  mongo: MongoSession,
  connectionId: string,
  credential: ResolvedCredential,
  session: ClientSession,
): Promise<void> {
  const accountId = verifiedAccountId(credential);
  const filter: Filter<AppApprovalDocument> = { connection_id: text(connectionId) };
  if (accountId !== null) filter.account_id = { $ne: accountId };
  await mongo.collections.appApprovals.deleteMany(filter, { session });
}

export class MongoClientAppStore implements IClientAppStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async createApp(app: ClientApp, keyHash: string): Promise<void> {
    await this.mongo.collections.clientApps.insertOne({
      _id: text(app.id),
      name: text(app.name),
      key_hash: text(keyHash),
      created_at: text(app.createdAt),
    });
  }

  async listApps(): Promise<ClientApp[]> {
    const rows = await this.mongo.collections.clientApps.find().sort({ created_at: 1, _id: 1 }).toArray();
    return rows.map(readApp);
  }

  async getApp(id: string): Promise<ClientApp | undefined> {
    const row = await this.mongo.collections.clientApps.findOne({ _id: text(id) });
    return row ? readApp(row) : undefined;
  }

  async findAppByKeyHash(keyHash: string): Promise<ClientApp | undefined> {
    const row = await this.mongo.collections.clientApps.findOne({ key_hash: text(keyHash) });
    return row ? readApp(row) : undefined;
  }

  async deleteApp(id: string): Promise<boolean> {
    const { clientApps, appApprovals } = this.mongo.collections;
    return this.mongo.transaction(async (session) => {
      await appApprovals.deleteMany({ app_id: text(id) }, { session });
      const result = await clientApps.deleteOne({ _id: text(id) }, { session });
      return result.deletedCount === 1;
    });
  }

  async saveApproval(approval: AppApproval, connectionRevision: string): Promise<boolean> {
    const { connections, clientApps, appApprovals } = this.mongo.collections;
    return this.mongo.transaction(async (session) => {
      // Writing both rows makes a concurrent reconnect or removal of the app conflict with this one.
      const fence = { $set: { approval_fence: crypto.randomUUID() } };
      const connection = await connections.updateOne(
        { _id: text(approval.connectionId), owner: text(approval.owner), revision: text(connectionRevision) },
        fence,
        { session },
      );
      const app = await clientApps.updateOne({ _id: text(approval.appId) }, fence, { session });
      if (connection.matchedCount === 0 || app.matchedCount === 0) return false;
      const key = { app_id: approval.appId, owner: approval.owner, connection_id: approval.connectionId };
      await appApprovals.deleteMany(key, { session });
      await appApprovals.insertOne(
        {
          _id: text(approval.id),
          ...key,
          service: text(approval.service),
          connection_name: text(approval.connectionName),
          account_id: approval.accountId,
          actions: approval.actions.map(text),
          scheduled: approval.scheduled,
          created_at: text(approval.createdAt),
        },
        { session },
      );
      return true;
    });
  }

  async findApproval(appId: string, owner: OwnerId, connectionId: string): Promise<AppApproval | undefined> {
    const row = await this.mongo.collections.appApprovals.findOne({
      app_id: text(appId),
      owner: text(owner),
      connection_id: text(connectionId),
    });
    return row ? readApproval(row) : undefined;
  }

  async listApprovals(owner?: OwnerId): Promise<AppApproval[]> {
    const rows = await this.mongo.collections.appApprovals
      .find(owner === undefined ? {} : { owner: text(owner) })
      .sort({ created_at: 1, _id: 1 })
      .toArray();
    return rows.map(readApproval);
  }

  async deleteApproval(id: string, owner?: OwnerId): Promise<boolean> {
    const filter: Filter<AppApprovalDocument> = { _id: text(id) };
    if (owner !== undefined) filter.owner = text(owner);
    return (await this.mongo.collections.appApprovals.deleteOne(filter)).deletedCount === 1;
  }
}

function readApp(row: WithId<ClientAppDocument>): ClientApp {
  return { id: row._id, name: row.name, createdAt: row.created_at };
}

function readApproval(row: WithId<AppApprovalDocument>): AppApproval {
  return {
    id: row._id,
    appId: row.app_id,
    owner: row.owner as OwnerId,
    connectionId: row.connection_id,
    service: row.service,
    connectionName: row.connection_name,
    accountId: row.account_id,
    actions: row.actions,
    scheduled: row.scheduled,
    createdAt: row.created_at,
  };
}
