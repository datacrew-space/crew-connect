// Added for crew-connect. See NOTICE.md.
import type { IOAuthStateStore, OAuthAuthorizationState } from "../../../oauth/oauth-flow-service.ts";
import type { OwnerId } from "../../../owner.ts";
import type { ISecretCodec } from "../../secrets/secret-codec-core.ts";
import type { MongoSession } from "./client.ts";

import { normalizeConnectionName } from "../../../connection-service.ts";
import { text } from "./client.ts";
import { connectionKey, initializeRetirement, lockRetirement } from "./retirement.ts";

export class MongoOAuthStateStore implements IOAuthStateStore {
  private readonly mongo: MongoSession;
  private readonly codec: ISecretCodec;

  constructor(mongo: MongoSession, codec: ISecretCodec) {
    this.mongo = mongo;
    this.codec = codec;
  }

  async deleteCreatedBefore(cutoff: string): Promise<void> {
    await this.mongo.collections.states.deleteMany({ created_at: { $lt: text(cutoff) } });
  }

  async set(state: OAuthAuthorizationState): Promise<void> {
    const key = connectionKey(state.owner, state.service, normalizeConnectionName(state.connectionName));
    const value = await this.codec.encode(JSON.stringify(state));
    await initializeRetirement(this.mongo, key, state.retirementGeneration);
    await this.mongo.transaction(async (session) => {
      if (!(await lockRetirement(this.mongo, key, state.retirementGeneration, session))) return;
      await this.mongo.collections.states.replaceOne(
        { _id: text(state.state), owner: key.owner },
        { ...key, value, created_at: state.createdAt },
        { upsert: true, session },
      );
    });
  }

  /** Read and delete in one step, so one callback can use a state. */
  async take(state: string): Promise<OAuthAuthorizationState | undefined> {
    const row = await this.mongo.collections.states.findOneAndDelete({ _id: text(state) });
    if (!row) return undefined;
    const value = JSON.parse(await this.codec.decode(row.value)) as OAuthAuthorizationState;
    return { ...value, owner: row.owner as OwnerId };
  }
}
