// Added for crew-connect. See NOTICE.md.
import { looseArray, optionalRecord, optionalString } from "../core/cast.ts";
import { ProviderDispatchRequestError, ProviderRequestError, readProviderErrorTextBody } from "./provider-runtime.ts";

/** Scope names arrive in an upstream header, so only values shaped like Google scopes are repeated. */
const plausibleScope =
  /^(?:openid|email|profile|https:\/\/mail\.google\.com\/|https:\/\/www\.googleapis\.com\/auth\/[a-z0-9._-]{1,80})$/;

/**
 * The error for a Google refusal that says the grant lacks an OAuth scope, or `undefined` for any other response.
 * Only Google's machine-readable markers count: a 403 for file sharing, quota or a disabled API carries none of them.
 * The message is ours, so no part of the response body or headers reaches it.
 */
export function readGoogleScopeRefusal(response: Response, body: string): ProviderRequestError | undefined {
  if (response.status !== 403) return undefined;
  const challenge = response.headers.get("www-authenticate") ?? "";
  if (!/\berror="insufficient_scope"/.test(challenge) && !hasScopeReason(body)) return undefined;

  const scopes = (/\bscope="([^"]*)"/.exec(challenge)?.[1] ?? "")
    .split(/\s+/)
    .filter((scope) => plausibleScope.test(scope))
    .slice(0, 20);
  const needed =
    scopes.length > 0
      ? `Google accepts any one of these: ${scopes.join(", ")}.`
      : "Google did not name the missing scope.";
  return new ProviderRequestError(
    403,
    `The Google connection has not been granted an OAuth scope this request needs. ${needed}`,
    { acceptedScopes: scopes },
    "insufficient_scope",
  );
}

/**
 * Proxy error reader for Google APIs. Anything but a scope refusal keeps the generic proxy behaviour: the bounded
 * response text is the message.
 */
export async function readGoogleProxyError(response: Response): Promise<ProviderRequestError> {
  const text = await readProviderErrorTextBody(response, "proxy error response");
  return (
    readGoogleScopeRefusal(response, text) ??
    new ProviderRequestError(response.status, text || `provider request failed with HTTP ${response.status}`)
  );
}

function hasScopeReason(body: string): boolean {
  let error: Record<string, unknown> | undefined;
  try {
    error = optionalRecord(optionalRecord(JSON.parse(body))?.error);
  } catch {
    return false;
  }
  const hasReason = (entries: unknown, reason: string): boolean =>
    looseArray(entries).some((entry) => optionalString(optionalRecord(entry)?.reason) === reason);
  return (
    hasReason(error?.details, "ACCESS_TOKEN_SCOPE_INSUFFICIENT") || hasReason(error?.errors, "insufficientPermissions")
  );
}

/** Reasons for a refusal that a wider grant would not lift: a disabled API, an administrator's policy, or quota. */
const nonScopeReasons = new Set([
  "accessNotConfigured",
  "SERVICE_DISABLED",
  "domainPolicy",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "quotaExceeded",
]);

/**
 * Read an account detail at connect that a narrow grant may not cover: `undefined` when Google refused it for scope,
 * or refused it without saying why and the recorded grant holds none of `readingScopes`. Anything else still fails,
 * including a rate limit and an error whose `reasons` name a cause other than the grant.
 */
export async function readIfGranted<T>(
  read: () => Promise<T>,
  recordedScope: unknown,
  readingScopes: readonly string[],
  refusalStatuses: readonly number[] = [403],
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ProviderRequestError) || error instanceof ProviderDispatchRequestError) throw error;
    if (error.code === "insufficient_scope") return undefined;
    const granted = optionalString(recordedScope)?.split(/\s+/);
    const reasons = "reasons" in error && Array.isArray(error.reasons) ? error.reasons : [];
    const refused =
      error.code === undefined &&
      refusalStatuses.includes(error.status) &&
      !reasons.some((reason) => nonScopeReasons.has(reason));
    if (refused && granted && !readingScopes.some((scope) => granted.includes(scope))) return undefined;
    throw error;
  }
}
