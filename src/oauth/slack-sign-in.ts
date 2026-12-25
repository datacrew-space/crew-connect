// Added for crew-connect. See NOTICE.md.

/**
 * Sign in with Slack (OpenID Connect), used only to learn which Slack person is at the browser. The code and
 * the tokens are used once and kept nowhere.
 */

import type { ProviderFetch } from "../providers/provider-runtime.ts";

import { optionalRecord, optionalString } from "../core/cast.ts";
import {
  createProviderFetch,
  ProviderRequestError,
  readProviderTextBody,
  runProviderRequest,
} from "../providers/provider-runtime.ts";

const issuer = "https://slack.com";
const authorizeUrl = `${issuer}/openid/connect/authorize`;
const tokenUrl = `${issuer}/api/openid.connect.token`;
const userInfoUrl = `${issuer}/api/openid.connect.userInfo`;
const timeoutMs = 10_000;
const maxAnswerBytes = 64 * 1024;

// Both addresses are fixed above, so no caller can point this at another host.
const slackFetch: ProviderFetch = createProviderFetch({ skipDnsValidation: true });

export interface SlackClient {
  clientId: string;
  clientSecret: string;
}

export interface SlackPerson {
  workspaceId: string;
  userId: string;
}

/** Slack did not confirm who signed in. The reason is from a fixed set and safe to log. */
export class SlackSignInError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super("Slack sign-in failed.");
    this.name = "SlackSignInError";
    this.reason = reason;
  }
}

export function slackAuthorizationUrl(clientId: string, redirectUri: string, state: string, nonce: string): string {
  const url = new URL(authorizeUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    scope: "openid",
    redirect_uri: redirectUri,
    state,
    nonce,
  }).toString();
  return url.toString();
}

/** Exchange the code Slack sent back and read who signed in. Anything missing or unexpected refuses. */
export async function identifySlackPerson(input: {
  client: SlackClient;
  code: string;
  redirectUri: string;
  nonce: string;
  signal: AbortSignal;
}): Promise<SlackPerson> {
  const { client, code, redirectUri, nonce, signal } = input;
  const granted = await callSlack(
    tokenUrl,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    },
    signal,
  );
  const subject = checkIdToken(granted.id_token, client.clientId, nonce);
  const accessToken = optionalString(granted.access_token);
  if (!accessToken) throw new SlackSignInError("no_access_token");

  const person = await callSlack(userInfoUrl, { headers: { authorization: `Bearer ${accessToken}` } }, signal);
  const workspaceId = optionalString(person["https://slack.com/team_id"]);
  const userId = optionalString(person["https://slack.com/user_id"]);
  if (person.sub !== subject || !workspaceId || !userId) throw new SlackSignInError("unexpected_user_info");
  return { workspaceId, userId };
}

/**
 * The subject of an id token that answers this sign-in. Its signature is not checked: it arrives straight from
 * Slack's token endpoint over TLS, which OpenID Connect accepts in place of the signature for this flow.
 */
function checkIdToken(idToken: unknown, clientId: string, nonce: string): string {
  const payload = optionalString(idToken)?.split(".")[1];
  const claims = payload ? readObject(Buffer.from(payload, "base64url").toString("utf8")) : undefined;
  const subject = optionalString(claims?.sub);
  if (
    !claims ||
    !subject ||
    claims.iss !== issuer ||
    claims.aud !== clientId ||
    claims.nonce !== nonce ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now()
  ) {
    throw new SlackSignInError("unexpected_id_token");
  }
  return subject;
}

/** One call to Slack, which reports most failures as HTTP 200 with `ok: false`. */
async function callSlack(url: string, init: RequestInit, signal: AbortSignal): Promise<Record<string, unknown>> {
  let answer: { ok: boolean; text: string };
  try {
    answer = await runProviderRequest({ signal, label: "Slack", timeoutMs }, async (deadline) => {
      const response = await slackFetch(url, { ...init, redirect: "manual", signal: deadline });
      return {
        ok: response.ok,
        text: await readProviderTextBody(response, "Slack answer", maxAnswerBytes, deadline),
      };
    });
  } catch (error) {
    // Its message can quote the transport, so only the status goes on.
    if (error instanceof ProviderRequestError) throw new SlackSignInError(`request_${error.status}`);
    throw error;
  }
  if (!answer.ok) throw new SlackSignInError("http_error");
  const body = readObject(answer.text);
  if (body?.ok !== true) throw new SlackSignInError("refused");
  return body;
}

/** The JSON object in `text`, or undefined for anything else. */
function readObject(text: string): Record<string, unknown> | undefined {
  try {
    return optionalRecord(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
