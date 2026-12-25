// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { CredentialValidators, ProviderExecutors, ProviderProxyExecutor } from "../../core/types.ts";

import { optionalString } from "../../core/cast.ts";
import { readGoogleProxyError, readIfGranted } from "../google-scope-refusal.ts";
import { googleJsonRequest } from "../googledrive/runtime-request.ts";
import { defineOAuthProviderExecutors } from "../provider-executors.ts";
import { defineProviderProxy, providerProxyEndpointPrefixes } from "../provider-proxy.ts";
import { ProviderDispatchRequestError, ProviderRequestError } from "../provider-runtime.ts";
import { youtubeActionHandlers } from "./runtime.ts";
import { youtubeReadScopes, youtubeWriteScopes } from "./scopes.ts";

const service = "youtube";
const youtubeOwnChannelUrl = "https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true";
const googleUserInfoUrl = "https://www.googleapis.com/oauth2/v3/userinfo";

export const executors: ProviderExecutors = defineOAuthProviderExecutors(service, youtubeActionHandlers);

const identityScopes = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
];

const channelReadingScopes = [...youtubeReadScopes, ...youtubeWriteScopes, "https://www.googleapis.com/auth/youtube"];

export const credentialValidators: CredentialValidators = {
  async oauth2(input, { fetcher, signal }) {
    const options = { accessToken: input.accessToken, fetcher, signal };
    const account = await readIfGranted(
      () => googleJsonRequest<{ email?: string; name?: string; sub?: string }>(googleUserInfoUrl, options),
      input.metadata.scope,
      identityScopes,
    );
    const channel = await readChosenChannel(options);
    const accountId = account?.email ?? account?.sub ?? channel?.id;
    const name = account?.name ?? account?.email ?? "YouTube User";
    return {
      profile: {
        ...(accountId ? { accountId } : {}),
        displayName: channel ? `${channel.title} (${channel.id})` : `${name} (channel unknown)`,
      },
      metadata: {
        currentAccount: account,
        youtubeChannel: channel ?? null,
      },
    };
  },
};

/**
 * The channel picked at consent. An upload-only grant may not be allowed to read it, and the lookup spends API quota,
 * so a refusal leaves the channel unknown instead of failing the connection.
 */
async function readChosenChannel(options: {
  accessToken: string;
  fetcher: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ id: string; title: string } | undefined> {
  try {
    const answer = await googleJsonRequest<{ items?: Array<{ id?: unknown; snippet?: { title?: unknown } }> }>(
      youtubeOwnChannelUrl,
      options,
    );
    const item = answer.items?.[0];
    const id = optionalString(item?.id);
    // The title is the channel owner's free text and is shown as part of the connection's name.
    const title = optionalString(item?.snippet?.title)
      ?.replace(/\p{Cc}+/gu, " ")
      .slice(0, 100);
    return id && title ? { id, title } : undefined;
  } catch (error) {
    if (!(error instanceof ProviderRequestError) || error instanceof ProviderDispatchRequestError) throw error;
    return undefined;
  }
}

export const proxy: ProviderProxyExecutor = defineProviderProxy({
  service,
  baseUrl: "https://www.googleapis.com",
  auth: { type: "oauth_bearer" },
  allowedEndpoint: providerProxyEndpointPrefixes("/youtube/v3", "/upload/youtube/v3"),
  readError: readGoogleProxyError,
});
