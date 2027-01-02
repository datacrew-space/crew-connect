// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../../owner.ts";
import type { IOwnerKeyStore } from "../../secrets/secret-vault.ts";
import type { MongoSession } from "./client.ts";

import { isDuplicateKey, text } from "./client.ts";

export class MongoOwnerKeyStore implements IOwnerKeyStore {
  private readonly mongo: MongoSession;

  constructor(mongo: MongoSession) {
    this.mongo = mongo;
  }

  async find(owner: OwnerId): Promise<string | undefined> {
    const row = await this.mongo.collections.ownerKeys.findOne({ _id: text(owner) });
    return row?.wrapped_key;
  }

  /** The owner is the `_id`, so of two first uses one inserts and the other reads what it wrote. */
  async insert(owner: OwnerId, wrappedKey: string): Promise<string> {
    try {
      await this.mongo.collections.ownerKeys.insertOne({
        _id: text(owner),
        wrapped_key: wrappedKey,
        created_at: new Date().toISOString(),
      });
      return wrappedKey;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
    const kept = await this.find(owner);
    if (kept === undefined) throw new Error("The owner's key was removed while it was being created.");
    return kept;
  }
}
