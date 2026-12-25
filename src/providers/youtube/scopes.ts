// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import { googleIdentityScopes } from "../googleads/scopes.ts";

export const youtubeReadScope = "https://www.googleapis.com/auth/youtube.readonly";
export const youtubeWriteScope = "https://www.googleapis.com/auth/youtube.force-ssl";

export const youtubeUploadScope = "https://www.googleapis.com/auth/youtube.upload";

/** Narrow grants, requested only by name. */
export const youtubeOptionalScopes: string[] = [youtubeUploadScope];

export const youtubeReadScopes: string[] = [youtubeReadScope];
export const youtubeWriteScopes: string[] = [youtubeWriteScope];
export const youtubeProviderScopes: string[] = [youtubeReadScope, youtubeWriteScope, ...googleIdentityScopes];
