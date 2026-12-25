// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { IConnectionStore, StoredLocalConnection } from "./connection-store.ts";
import type { ProviderHttpDispatchOptions } from "./core/provider-http-dispatch.ts";
import type { OAuthCredential } from "./core/token-renewal.ts";
import type { ResolvedCredential } from "./core/types.ts";
import type { IOAuthCredentialRefresher } from "./oauth/oauth-credential-refresh-service.ts";

import { ConnectionError } from "./connection-error.ts";
import { withProviderHttpDispatchResult } from "./providers/provider-runtime.ts";

interface CredentialResolverOptions {
  store: IConnectionStore;
  oauthCredentials?: IOAuthCredentialRefresher;
  providerHttpDispatch?: ProviderHttpDispatchOptions;
  /** Google keeps the refresh token across refreshes, so only the access token tells two refreshes apart. */
  isGoogleOAuth?: (service: string) => boolean;
}

const OAUTH_REFRESH_PERSIST_ATTEMPTS = 3;

/**
 * Lays a refresh result onto the connection's current credential. A refresh owns the token
 * fields and the metadata keys it changed; everything else on `current` belongs to whoever
 * bumped the revision and is kept.
 */
function mergeRefreshedOAuthCredential(
  current: OAuthCredential,
  spent: OAuthCredential,
  refreshed: OAuthCredential,
): OAuthCredential {
  const metadata = { ...current.metadata };
  for (const [key, value] of Object.entries(refreshed.metadata)) {
    if (JSON.stringify(value) !== JSON.stringify(spent.metadata[key])) metadata[key] = value;
  }
  // A successful refresh proves the authorization is live, so a concurrent refusal's mark is stale.
  delete metadata.oauthReauthRequired;
  const grantedScopes = refreshed.profile.grantedScopes;
  return {
    ...current,
    profile:
      JSON.stringify(grantedScopes) === JSON.stringify(spent.profile.grantedScopes)
        ? current.profile
        : { ...current.profile, grantedScopes },
    accessToken: refreshed.accessToken,
    tokenType: refreshed.tokenType,
    expiresAt: refreshed.expiresAt,
    refreshToken: refreshed.refreshToken,
    providerSecret: refreshed.providerSecret,
    metadata,
  };
}

/** Resolves stored credentials and owns refresh coalescing and revision-safe persistence. */
export class CredentialResolver {
  private readonly store: IConnectionStore;
  private readonly oauthCredentials?: IOAuthCredentialRefresher;
  private readonly providerHttpDispatch?: ProviderHttpDispatchOptions;
  private readonly isGoogleOAuth?: (service: string) => boolean;
  private readonly oauthCredentialRefreshes = new Map<string, Promise<OAuthCredential>>();
  private readonly rejectedTokenRenewals = new Map<string, Promise<OAuthCredential | undefined>>();

  constructor(options: CredentialResolverOptions) {
    this.store = options.store;
    this.oauthCredentials = options.oauthCredentials;
    this.providerHttpDispatch = options.providerHttpDispatch;
    this.isGoogleOAuth = options.isGoogleOAuth;
  }

  async resolve(connection: StoredLocalConnection): Promise<ResolvedCredential> {
    return connection.credential.authType === "oauth2"
      ? this.resolveOAuthCredential(connection, connection.credential)
      : connection.credential;
  }

  /**
   * Replace an access token the provider refused before it expired. Calls refused together share one refresh, and a
   * token another run already stored is used as it is. Undefined means the refusal stands: the connection was
   * replaced, or it has nothing to refresh with.
   */
  async renewRejected(connection: StoredLocalConnection, spent: OAuthCredential): Promise<OAuthCredential | undefined> {
    const key = JSON.stringify([connection.id, spent.metadata.oauthAuthorizationId, spent.accessToken]);
    let renewal = this.rejectedTokenRenewals.get(key);
    if (!renewal) {
      renewal = this.renewStoredCredential(connection, spent).finally(() => this.rejectedTokenRenewals.delete(key));
      this.rejectedTokenRenewals.set(key, renewal);
    }
    return renewal;
  }

  private async renewStoredCredential(
    connection: StoredLocalConnection,
    spent: OAuthCredential,
  ): Promise<OAuthCredential | undefined> {
    const stored = await this.readSameAuthorization(connection, spent);
    if (!stored) return undefined;
    assertAuthorizationLive(connection.service, stored.credential);
    if (stored.credential.accessToken !== spent.accessToken) return stored.credential;
    if (!stored.credential.refreshToken || !this.oauthCredentials) return undefined;
    try {
      return await this.refreshOnce(stored, stored.credential, this.oauthCredentials);
    } catch (error) {
      if (!(error instanceof ConnectionError) || error.code !== "oauth_reauth_required") throw error;
      // Another server may have refreshed, or the owner reconnected, while this refresh was being refused.
      const current = await this.readSameAuthorization(connection, spent);
      if (!current) return undefined;
      if (current.credential.accessToken !== spent.accessToken) return current.credential;
      throw error;
    }
  }

  private async readSameAuthorization(
    { owner, id, service, connectionName }: StoredLocalConnection,
    spent: OAuthCredential,
  ): Promise<(StoredLocalConnection & { credential: OAuthCredential }) | undefined> {
    const current = await this.store.get(owner, service, connectionName);
    if (
      current?.source === "saas" ||
      current?.id !== id ||
      current.credential.authType !== "oauth2" ||
      current.credential.metadata.oauthAuthorizationId !== spent.metadata.oauthAuthorizationId
    ) {
      return undefined;
    }
    return { ...current, credential: current.credential };
  }

  private async resolveOAuthCredential(
    connection: StoredLocalConnection,
    credential: OAuthCredential,
  ): Promise<OAuthCredential> {
    const service = connection.service;
    assertAuthorizationLive(service, credential);
    if (!isOAuthCredentialExpired(credential)) {
      return credential;
    }

    if (!credential.refreshToken) {
      throw new ConnectionError(
        "oauth_token_expired",
        `${service} OAuth access token expired and no refresh token is available. Reconnect ${service}.`,
      );
    }

    if (!this.oauthCredentials) {
      throw new ConnectionError(
        "oauth_refresh_unavailable",
        `${service} OAuth access token expired and this runtime cannot refresh it.`,
      );
    }

    return this.refreshOnce(connection, credential, this.oauthCredentials);
  }

  private async refreshOnce(
    connection: StoredLocalConnection,
    credential: OAuthCredential,
    refresher: IOAuthCredentialRefresher,
  ): Promise<OAuthCredential> {
    // Single-flight on the refresh token being spent, not the row revision: a single-use
    // (rotating) refresh token must reach the provider once even when an unrelated write
    // bumps the revision mid-refresh. A new authorization must refresh independently,
    // even when the provider reuses the same refresh token across reconnects.
    const refreshKey = JSON.stringify([
      connection.id,
      credential.refreshToken,
      credential.metadata.oauthAuthorizationId,
    ]);
    const currentRefresh = this.oauthCredentialRefreshes.get(refreshKey);
    if (currentRefresh) {
      return currentRefresh;
    }

    const refresh = this.refreshOAuthCredential(connection, credential, refresher);
    this.oauthCredentialRefreshes.set(refreshKey, refresh);
    try {
      return await refresh;
    } finally {
      if (this.oauthCredentialRefreshes.get(refreshKey) === refresh) {
        this.oauthCredentialRefreshes.delete(refreshKey);
      }
    }
  }

  private async refreshOAuthCredential(
    connection: StoredLocalConnection,
    credential: OAuthCredential,
    refresher: IOAuthCredentialRefresher,
  ): Promise<OAuthCredential> {
    const { owner, id, revision, service, connectionName } = connection;
    let nextCredential: OAuthCredential;
    try {
      nextCredential = await withProviderHttpDispatchResult(
        { operation: "oauth", service, connectionId: id, connectionName },
        () => refresher.refresh(service, credential),
        this.providerHttpDispatch,
      );
    } catch (error) {
      if (error instanceof ConnectionError && error.code === "oauth_reauth_required") {
        // The revision fence prevents a late refusal from marking a replacement authorization as expired.
        await this.store.updateCredential(
          {
            owner,
            id,
            revision,
            service,
            connectionName,
            credential: { ...credential, metadata: { ...credential.metadata, oauthReauthRequired: true } },
          },
          true,
        );
      }
      throw error;
    }
    // The provider has now spent the old refresh token. With rotating single-use refresh
    // tokens, discarding `nextCredential` loses the connection for good, so a lost
    // revision race re-reads the row and lands the refreshed token fields on the latest
    // revision, as long as that row still holds the credential this refresh spent.
    let target: StoredLocalConnection = { ...connection, source: "local", credential: nextCredential };
    for (let attempt = 0; attempt < OAUTH_REFRESH_PERSIST_ATTEMPTS; attempt++) {
      if (await this.store.updateCredential(target, true)) return target.credential as OAuthCredential;
      const current = await this.store.get(owner, service, connectionName);
      if (
        current?.source === "saas" ||
        current?.id !== id ||
        current.credential.authType !== "oauth2" ||
        current.credential.refreshToken !== credential.refreshToken ||
        current.credential.metadata.oauthAuthorizationId !== credential.metadata.oauthAuthorizationId
      ) {
        // Deleted, converted, reconnected, or already rotated elsewhere: never overwrite it.
        break;
      }
      // Another server's refresh landed first. Its token is as good as this one, so keep it.
      if (this.isGoogleOAuth?.(service) && current.credential.accessToken !== credential.accessToken) {
        return current.credential;
      }
      target = {
        ...current,
        credential: mergeRefreshedOAuthCredential(current.credential, credential, nextCredential),
      };
    }
    throw new ConnectionError(
      "connection_not_found",
      `${service} connection changed while its OAuth credential was refreshing. Retry the action.`,
    );
  }
}

function assertAuthorizationLive(service: string, credential: OAuthCredential): void {
  if (credential.metadata.oauthReauthRequired === true) {
    throw new ConnectionError("oauth_reauth_required", `OAuth authorization is no longer valid. Reconnect ${service}.`);
  }
}

export function isOAuthCredentialExpired(credential: Extract<ResolvedCredential, { authType: "oauth2" }>): boolean {
  if (!credential.expiresAt) {
    return false;
  }

  const expiresAt = Date.parse(credential.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= Date.now() + 60_000;
}
