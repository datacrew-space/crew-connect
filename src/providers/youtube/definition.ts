// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ProviderDefinition } from "../../core/types.ts";

import { youtubeActions } from "./actions.ts";
import { youtubeOptionalScopes, youtubeProviderScopes } from "./scopes.ts";

const service = "youtube";

export const provider: ProviderDefinition = {
  service,
  displayName: "YouTube",
  categories: ["Design & Media", "Social"],
  authTypes: ["oauth2"],
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      scopes: youtubeProviderScopes,
      optionalScopes: youtubeOptionalScopes,
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
      },
    },
  ],
  homepageUrl: "https://www.youtube.com/",
  actions: youtubeActions,
};
