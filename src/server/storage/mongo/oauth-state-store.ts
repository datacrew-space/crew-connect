// Added for crew-connect. See NOTICE.md.
import type { IOAuthStateStore, OAuthAuthorizationState } from "../../../oauth/oauth-flow-service.ts";
import type { OwnerId } from "../../../owner.ts";
import type { SecretVault } from "../../secrets/secret-vault.ts";
import type { MongoSession } from "./client.ts";

import { normalizeConnectionName } from "../../../connection-service.ts";
import { secretRecords } from "../../secrets/secret-records.ts";
import { text } from "./client.ts";
import { connectionKey, initializeRetirement, lockRetirement } from "./retirement.ts";

export class MongoOAuthStateStore implements IOAuthStateStore {
  private readonly mongo: MongoSession;
  private readonly vault: SecretVault;

  constructor(mongo: MongoSession, vault: SecretVault) {
    this.mongo = mongo;
    this.vault = vault;
  }

  async deleteCreatedBefore(cutoff: string): Promise<void> {
    await this.mongo.collections.states.deleteMany({ created_at: { $lt: text(cutoff) } });
  }

  async set(state: OAuthAuthorizationState): Promise<void> {
    const key = connectionKey(state.owner, state.service, normalizeConnectionName(state.connectionName));
    const record = secretRecords.oauthState(state.state);
    const value = await this.vault.sealFor(state.owner, record, JSON.stringify(state));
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
    const owner = row.owner as OwnerId;
    const value = await this.vault.openFor(owner, secretRecords.oauthState(state), row.value);
    return { ...(JSON.parse(value) as OAuthAuthorizationState), owner };
  }
}
