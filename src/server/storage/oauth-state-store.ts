// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { IOAuthStateStore, OAuthAuthorizationState } from "../../oauth/oauth-flow-service.ts";
import type { OwnerId } from "../../owner.ts";
import type { SecretVault } from "../secrets/secret-vault.ts";
import type { RequestTransaction } from "./connection-request-store.ts";

import { normalizeConnectionName } from "../../connection-service.ts";
import { secretRecords } from "../secrets/secret-records.ts";
import { initializeRetirement, lockRetirement, retirementMatches } from "./connection-retirement.ts";

/** Pending OAuth state shares the same durable fence and transaction as credential retirement. */
export class SqlOAuthStateStore implements IOAuthStateStore {
  private readonly transaction: RequestTransaction;
  private readonly vault: SecretVault;

  constructor(transaction: RequestTransaction, vault: SecretVault) {
    this.transaction = transaction;
    this.vault = vault;
  }

  async deleteCreatedBefore(cutoff: string): Promise<void> {
    await this.transaction([{ sql: "delete from oauth_states where created_at < ?", values: [cutoff] }]);
  }

  async set(state: OAuthAuthorizationState): Promise<void> {
    const connectionName = normalizeConnectionName(state.connectionName);
    const value = await this.vault.sealFor(state.owner, secretRecords.oauthState(state.state), JSON.stringify(state));
    const fence = retirementMatches(state.owner, state.service, connectionName, state.retirementGeneration);
    await this.transaction([
      initializeRetirement(state.owner, state.service, connectionName, state.retirementGeneration),
      lockRetirement(state.owner, state.service, connectionName, state.retirementGeneration),
      {
        sql: `insert into oauth_states (state, value, created_at, owner, service, connection_name)
        select ?, ?, ?, ?, ?, ? where ${fence.sql}
        on conflict(state) do update set value = excluded.value, created_at = excluded.created_at,
          owner = excluded.owner, service = excluded.service, connection_name = excluded.connection_name`,
        values: [state.state, value, state.createdAt, state.owner, state.service, connectionName, ...fence.values],
      },
    ]);
  }

  async take(state: string): Promise<OAuthAuthorizationState | undefined> {
    const [[row]] = await this.transaction([
      { sql: "delete from oauth_states where state = ? returning value, owner", values: [state] },
    ]);
    if (!row) return undefined;
    const owner = row.owner as OwnerId;
    const value = await this.vault.openFor(owner, secretRecords.oauthState(state), row.value as string);
    // The column is authoritative.
    return { ...(JSON.parse(value) as OAuthAuthorizationState), owner };
  }
}
