// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../../owner.ts";
import type { ISlackPersonStore } from "../slack-person-store.ts";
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
