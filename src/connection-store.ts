// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { CredentialProfile, ResolvedCredential } from "./core/types.ts";
import type { OwnerId } from "./owner.ts";

export interface SaasConnectionReference {
  managedProjectId: string;
  providerConfigId: string;
  externalUserId: string;
  connectedAccountId: string;
  localRequestId: string;
}

export interface StoredSaasConnection {
  source: "saas";
  credential?: never;
  owner: OwnerId;
  id: string;
  revision: string;
  service: string;
  connectionName: string;
  reference: SaasConnectionReference;
  profile: CredentialProfile;
  status: "active" | "reauth_required";
  comment: string | null;
}

export type StoredConnection = StoredLocalConnection | StoredSaasConnection;

export interface StoredLocalConnection {
  source?: "local";
  owner: OwnerId;
  id: string;
  revision: string;
  service: string;
  connectionName: string;
  credential: ResolvedCredential;
}

/**
 * Storage contract for local and SaaS provider connections. A connection name is unique per owner and service,
 * and every read and write stays within the named owner.
 */
export interface IConnectionStore {
  get(owner: OwnerId, service: string, connectionName: string): Promise<StoredConnection | undefined>;
  getRetirementGeneration(owner: OwnerId, service: string, connectionName: string): Promise<string>;
  setIfCurrentGeneration(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ): Promise<StoredLocalConnection | undefined>;
  set(
    owner: OwnerId,
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
  ): Promise<StoredLocalConnection>;
  updateCredential(input: StoredLocalConnection, refresh?: boolean): Promise<boolean>;
  delete(owner: OwnerId, service: string, connectionName: string): Promise<void>;
  list(owner: OwnerId): Promise<StoredConnection[]>;
}
