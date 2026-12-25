// Added for crew-connect. See NOTICE.md.
import type { OAuthCredential, RejectedTokenRenewer } from "./token-renewal.ts";

import { describe, expect, it, vi } from "vitest";
import { createGuardedFetch } from "./guarded-fetch.ts";
import { TokenRenewal, withTokenRenewal } from "./token-renewal.ts";

const api = "https://www.googleapis.com/upload";

function credential(accessToken: string): OAuthCredential {
  return {
    authType: "oauth2",
    accessToken,
    tokenType: "Bearer",
    refreshToken: "refresh",
    profile: { accountId: "person", displayName: "Person", grantedScopes: [] },
    metadata: {},
  };
}

/** A transport that accepts only the `new` token, plus the requests it saw. */
function standIn(redirects: Record<string, string> = {}) {
  const seen: { url: string; authorization: string | null }[] = [];
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const authorization = request.headers.get("authorization");
    seen.push({ url: request.url, authorization });
    const location = redirects[request.url];
    if (location) return new Response(null, { status: 302, headers: { location } });
    return new Response(null, { status: authorization === "Bearer new" ? 200 : 401 });
  });
  return { seen, transport };
}

async function send(
  renew: RejectedTokenRenewer,
  transport: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<{ response: Response; renewal: TokenRenewal }> {
  const renewal = new TokenRenewal(credential("old"), renew);
  const guarded = createGuardedFetch({ fetch: transport });
  const headers = { authorization: "Bearer old", ...(init.headers as Record<string, string>) };
  const response = await withTokenRenewal(renewal, () => guarded(url, { ...init, headers }));
  return { response, renewal };
}

const refreshed = () => vi.fn<RejectedTokenRenewer>(async () => credential("new"));

describe("a refused Google token", () => {
  it("is refreshed and the one request repeated", async () => {
    const { seen, transport } = standIn();
    const renew = refreshed();

    const { response, renewal } = await send(renew, transport, api, { method: "POST", body: "content" });

    expect(response.status).toBe(200);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(seen.map((request) => request.authorization)).toEqual(["Bearer old", "Bearer new"]);
    expect(renewal.credential.accessToken).toBe("new");
  });

  it("does not send a streamed body twice", async () => {
    const { seen, transport } = standIn();
    const renew = refreshed();
    const body = new Blob(["content"]).stream();

    const { response, renewal } = await send(renew, transport, api, {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);

    expect(response.status).toBe(401);
    expect(seen).toHaveLength(1);
    // The grant is still checked, so a revoked one is noticed.
    expect(renew).toHaveBeenCalledTimes(1);
    const failed = { ok: false, error: { code: "authorization_failed", message: "Refused." } };
    expect(renewal.explain(failed)).toEqual(failed);
  });

  it.each([
    "http://www.googleapis.com/upload",
    "https://lh3.googleusercontent.com/media",
    "https://googleapis.com.example.com/upload",
    "https://example.com/upload",
  ])("is not refreshed for %s", async (url) => {
    const { seen, transport } = standIn();
    const renew = refreshed();

    const { response } = await send(renew, transport, url);

    expect(response.status).toBe(401);
    expect(renew).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("is not refreshed when the request carried another token", async () => {
    const { transport } = standIn();
    const renew = refreshed();

    await send(renew, transport, api, { headers: { authorization: "Bearer someone-else" } });

    expect(renew).not.toHaveBeenCalled();
  });

  it("is not refreshed when a redirect leaves Google", async () => {
    const { seen, transport } = standIn({ [api]: "https://example.com/elsewhere" });
    const renew = refreshed();

    await send(renew, transport, api);

    expect(renew).not.toHaveBeenCalled();
    expect(seen.map((request) => request.authorization)).toEqual(["Bearer old", null]);
  });

  it("is refreshed outside the dispatch admission, and the repeat is admitted again", async () => {
    const { transport } = standIn();
    let admitted = 0;
    let admissions = 0;
    const renewal = new TokenRenewal(credential("old"), async () => {
      expect(admitted).toBe(0);
      return credential("new");
    });
    const guarded = createGuardedFetch({
      fetch: transport,
      dispatchAttempt: async (_attempt, _signal, dispatch) => {
        admissions += 1;
        admitted += 1;
        try {
          return await dispatch();
        } finally {
          admitted -= 1;
        }
      },
    });

    const response = await withTokenRenewal(renewal, () => guarded(api, { headers: { authorization: "Bearer old" } }));

    expect(response.status).toBe(200);
    expect(admissions).toBe(2);
  });
});
