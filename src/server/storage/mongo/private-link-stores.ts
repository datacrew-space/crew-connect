// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../../owner.ts";
import type { ISlackPersonStore } from "../slack-person-store.ts";
import type { ISlackSignInStore } from "../slack-sign-in-store.ts";
import type { ISpentLinkStore } from "../spent-link-store.ts";
import type { MongoSession } from "./client.ts";

import { spentLinkRetentionMs } from "../spent-link-store.ts";
import { isDuplicateKey, text } from "./client.ts";

export class MongoSlackPersonStore implements ISlackPersonStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async ownerFor(workspaceId: string, userId: string): Promise<OwnerId> {
    const { slackPeople } = this.mongo.collections;
    const pair = { workspace_id: text(workspaceId), user_id: text(userId) };
    try {
      await slackPeople.updateOne(
        pair,
        { $setOnInsert: { owner: crypto.randomUUID(), created_at: new Date().toISOString() } },
        { upsert: true },
      );
    } catch (error) {
      // Another first use inserted the pair between this one's read and its insert.
      if (!isDuplicateKey(error)) throw error;
    }
    const person = await slackPeople.findOne(pair);
    if (!person) throw new Error("The Slack person was removed while its owner was being read.");
    return person.owner as OwnerId;
  }

  async findOwner(workspaceId: string, userId: string): Promise<OwnerId | undefined> {
    const pair = { workspace_id: text(workspaceId), user_id: text(userId) };
    const person = await this.mongo.collections.slackPeople.findOne(pair);
    return person?.owner as OwnerId | undefined;
  }
}

export class MongoSlackSignInStore implements ISlackSignInStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async save(state: string, browserHash: string, value: string, expiresAt: string): Promise<void> {
    const { slackSignIns } = this.mongo.collections;
    await slackSignIns.deleteMany({ expires_at: { $lte: new Date().toISOString() } });
    await slackSignIns.insertOne({
      _id: text(state),
      browser_hash: text(browserHash),
      value: text(value),
      expires_at: text(expiresAt),
    });
  }

  /** Read and delete in one step, so one caller gets the value. */
  async take(state: string, browserHash: string): Promise<string | undefined> {
    const row = await this.mongo.collections.slackSignIns.findOneAndDelete({
      _id: text(state),
      browser_hash: text(browserHash),
      expires_at: { $gt: new Date().toISOString() },
    });
    return row?.value;
  }
}

export class MongoSpentLinkStore implements ISpentLinkStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async isSpent(linkId: string): Promise<boolean> {
    return (await this.mongo.collections.spentLinks.findOne({ _id: text(linkId) })) !== null;
  }

  /** The unique `_id` picks the one winner. */
  async spend(linkId: string, expiresAt: string): Promise<boolean> {
    const { spentLinks } = this.mongo.collections;
    await spentLinks.deleteMany({ expires_at: { $lt: new Date(Date.now() - spentLinkRetentionMs).toISOString() } });
    try {
      await spentLinks.insertOne({ _id: text(linkId), expires_at: text(expiresAt) });
      return true;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      return false;
    }
  }
}
