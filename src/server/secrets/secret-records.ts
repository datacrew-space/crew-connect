// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";

/** The place a value is stored: its table or link, then what identifies the row. */
export type SecretRecord = readonly string[];

/** Every place an encrypted value is kept. Stores and key rotation both name a record through here. */
export const secretRecords = {
  // Sealed with the owner's key.
  connection: (service: string, connectionName: string): SecretRecord => ["connections", service, connectionName],
  requestValue: (id: string): SecretRecord => ["connection_requests.value", id],
  requestCandidate: (id: string): SecretRecord => ["connection_requests.candidate_value", id],
  requestReturnUri: (id: string): SecretRecord => ["connection_requests.return_uri", id],
  oauthState: (state: string): SecretRecord => ["oauth_states", state],
  trigger: (id: string): SecretRecord => ["trigger_subscriptions", id],
  idempotency: (keyHash: string): SecretRecord => ["idempotency_records", keyHash],
  // Sealed with the service key: these belong to no person.
  ownerKey: (owner: string): SecretRecord => ["owner_keys", owner],
  oauthClientConfig: (service: string): SecretRecord => ["oauth_client_configs", service],
  saasProject: (managedProjectId: string): SecretRecord => ["managed_project", managedProjectId],
  marketplaceConfig: (): SecretRecord => ["marketplace_config"],
  slackSignIn: (state: string): SecretRecord => ["slack_sign_ins", state],
  privateLink: (linkId: string): SecretRecord => ["private_link", linkId],
};

/** What the cipher authenticates. JSON keeps the parts apart whatever characters they hold. */
export function secretContext(record: SecretRecord, owner?: OwnerId): string {
  return JSON.stringify(owner === undefined ? ["service", ...record] : ["owner", owner, ...record]);
}
