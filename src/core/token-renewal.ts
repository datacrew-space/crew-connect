// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "./types.ts";

import { AsyncLocalStorage } from "node:async_hooks";
import { ConnectionError } from "../connection-error.ts";

export type OAuthCredential = Extract<ResolvedCredential, { authType: "oauth2" }>;

/**
 * Replaces an access token Google refused. Undefined means there is nothing to replace it with and the refusal stands;
 * a ConnectionError says the refresh itself failed.
 */
export type RejectedTokenRenewer = () => Promise<OAuthCredential | undefined>;

export const googleOAuthTokenUrl = "https://oauth2.googleapis.com/token";

const stillRefused =
  "Google still refuses after a token refresh, so the connection may be missing a permission this request needs.";

interface FailedResult {
  ok: boolean;
  error?: { code: string; message: string; details?: unknown };
}

/**
 * One run's answer to a Google access token that is refused before it expires: refresh it once and repeat the single
 * HTTP request that was refused. Only a request that carried this run's token to a Google API host counts.
 */
export class TokenRenewal {
  /** The credential the run holds now. */
  credential: OAuthCredential;
  /** Why the refresh failed, when it did. */
  failure?: ConnectionError;

  private readonly renew: RejectedTokenRenewer;
  private readonly superseded = new Set<string>();
  private attempt?: Promise<void>;
  private refusedAfterRenewal = false;

  constructor(credential: OAuthCredential, renew: RejectedTokenRenewer) {
    this.credential = credential;
    this.renew = renew;
  }

  /** Send one HTTP request, and send it once more with a new token when Google refuses the one it carried. */
  async send(
    url: URL,
    headersInit: HeadersInit | undefined,
    replayable: boolean,
    transport: (headers?: Headers) => Promise<Response>,
  ): Promise<Response> {
    const headers = new Headers(headersInit);
    let token = /^bearer (.+)$/iu.exec(headers.get("authorization") ?? "")?.[1];
    if (!token || url.protocol !== "https:" || !url.hostname.endsWith(".googleapis.com")) return transport();

    const replaced = this.superseded.has(token);
    if (replaced) {
      token = this.credential.accessToken;
      headers.set("authorization", `Bearer ${token}`);
    }
    if (token !== this.credential.accessToken) return transport();

    const response = await transport(replaced ? headers : undefined);
    if (response.status !== 401) return response;
    // A late refusal of a token that has since been replaced needs no second refresh.
    if (token === this.credential.accessToken) {
      if (this.superseded.size > 0) {
        this.refusedAfterRenewal = true;
        return response;
      }
      this.attempt ??= this.replaceToken();
      await this.attempt;
    }
    if (token === this.credential.accessToken || !replayable) return response;

    await response.body?.cancel();
    headers.set("authorization", `Bearer ${this.credential.accessToken}`);
    const resent = await transport(headers);
    if (resent.status === 401) this.refusedAfterRenewal = true;
    return resent;
  }

  /** Say what the refusal behind a failed run turned out to be. A successful run is left alone. */
  explain<T extends FailedResult>(result: T): T {
    if (result.ok || !result.error) return result;
    if (this.failure) return { ...result, error: { code: this.failure.code, message: this.failure.message } };
    if (!this.refusedAfterRenewal || result.error.code !== "authorization_failed") return result;
    return { ...result, error: { ...result.error, message: `${result.error.message} ${stillRefused}` } };
  }

  private async replaceToken(): Promise<void> {
    const spent = this.credential.accessToken;
    try {
      const renewed = await this.renew();
      if (!renewed || renewed.accessToken === spent) return;
      this.superseded.add(spent);
      this.credential = renewed;
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      this.failure = error;
    }
  }
}

const activeRenewal = new AsyncLocalStorage<TokenRenewal | undefined>();

/** Let every guarded request made while `run` is in progress renew this run's token. */
export function withTokenRenewal<T>(renewal: TokenRenewal | undefined, run: () => T): T {
  return activeRenewal.run(renewal, run);
}

export function currentTokenRenewal(): TokenRenewal | undefined {
  return activeRenewal.getStore();
}
