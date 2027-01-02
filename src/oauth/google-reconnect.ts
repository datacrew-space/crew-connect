// Added for crew-connect. See NOTICE.md.
import type { OAuth2AuthDefinition, ResolvedCredential } from "../core/types.ts";

import { ConnectionError } from "../connection-error.ts";
import { optionalRecord, optionalString } from "../core/cast.ts";
import { googleOAuthTokenUrl } from "../core/token-renewal.ts";
import { verifiedAccountId } from "../server/storage/client-app-store.ts";

type OAuthCredential = Extract<ResolvedCredential, { authType: "oauth2" }>;

/** What a Google connection is bound to, as far as Google named it. */
interface GoogleBinding {
  account?: string;
  channel?: string;
}

/** Google reports these two identity scopes under longer names than the ones a request uses. */
const requestNames: Record<string, string> = {
  "https://www.googleapis.com/auth/userinfo.email": "email",
  "https://www.googleapis.com/auth/userinfo.profile": "profile",
};

export function isGoogleOAuth(auth: OAuth2AuthDefinition): boolean {
  return auth.tokenUrl === googleOAuthTokenUrl;
}

function readBinding(service: string, credential: OAuthCredential): GoogleBinding {
  const channel = optionalString(optionalRecord(credential.metadata.youtubeChannel)?.id);
  const user = optionalRecord(credential.metadata.currentAccount);
  const verified = verifiedAccountId(credential) ?? undefined;
  // A channel id, and the stand-in used when Google named nobody, say nothing about the account.
  const named = verified === channel || verified === `${service}:oauth2` ? undefined : verified;
  return { account: optionalString(user?.sub) ?? optionalString(user?.email) ?? named, channel };
}

/**
 * Whether a later consent can be checked against this connection. YouTube needs the channel, which is picked at
 * consent and which the account alone does not settle.
 */
export function knowsGoogleBinding(service: string, credential: OAuthCredential): boolean {
  const binding = readBinding(service, credential);
  return service === "youtube" ? binding.channel !== undefined : binding.account !== undefined;
}

export function unknownGoogleBinding(service: string): ConnectionError {
  const what = service === "youtube" ? "channel" : "account";
  return new ConnectionError(
    "account_unknown",
    `Google never named the ${what} of this connection, so a new consent cannot be checked against it. Disconnect ${service} and connect it again.`,
  );
}

/**
 * What to store when a new consent replaces a Google connection: only the same account and channel, and never
 * without the refresh token that was already held.
 */
export function replacingGoogleCredential(
  service: string,
  stored: OAuthCredential,
  next: OAuthCredential,
): OAuthCredential {
  if (!knowsGoogleBinding(service, stored)) throw unknownGoogleBinding(service);
  const before = readBinding(service, stored);
  const after = readBinding(service, next);
  if (
    (before.account !== undefined && before.account !== after.account) ||
    (before.channel !== undefined && before.channel !== after.channel)
  ) {
    throw new ConnectionError(
      "account_mismatch",
      `This consent is for another Google account or channel than the ${service} connection. Nothing was changed.`,
    );
  }
  // Google sends a refresh token on a first authorization; a later consent may leave it out.
  if (next.refreshToken !== undefined || stored.refreshToken === undefined) return next;
  if (stored.metadata.oauthClientId !== next.metadata.oauthClientId) {
    throw new ConnectionError(
      "refresh_token_missing",
      `Google sent no refresh token for the new OAuth client of ${service}. Disconnect it and connect it again.`,
    );
  }
  return { ...next, refreshToken: stored.refreshToken };
}

/** The granted scopes of a Google connection that a new consent can ask for again, under their request names. */
export function grantedGoogleScopes(auth: OAuth2AuthDefinition, stored: OAuthCredential): string[] {
  const requestable = new Set([...auth.scopes, ...(auth.optionalScopes ?? [])]);
  return (stored.profile.grantedScopes ?? [])
    .map((scope) => (requestable.has(scope) ? scope : (requestNames[scope] ?? scope)))
    .filter((scope) => requestable.has(scope));
}
