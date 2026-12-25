import { describe, expect, it } from "vitest";
import { readGoogleProxyError, readGoogleScopeRefusal } from "./google-scope-refusal.ts";

const readonly = "https://www.googleapis.com/auth/drive.readonly";

function refusal(body: unknown, headers: Record<string, string> = {}, status = 403) {
  const text = JSON.stringify(body);
  return readGoogleScopeRefusal(new Response(text, { status, headers }), text);
}

describe("Google scope refusals", () => {
  it.each([
    ["error details", { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, {}],
    ["classic errors", { error: { errors: [{ reason: "insufficientPermissions" }] } }, {}],
    ["challenge header", {}, { "www-authenticate": 'Bearer error="insufficient_scope"' }],
  ])("is recognised from %s", (_form, body, headers) => {
    expect(refusal(body, headers)).toMatchObject({
      status: 403,
      code: "insufficient_scope",
      details: { acceptedScopes: [] },
      message: expect.stringContaining("Google did not name the missing scope."),
    });
  });

  it("names only plausible scopes from the header", () => {
    const error = refusal(
      { error: { message: "secret body" } },
      {
        "www-authenticate": `Bearer error="insufficient_scope", scope="${readonly} ya29.token https://evil.example/x"`,
      },
    )!;
    expect(error.details).toEqual({ acceptedScopes: [readonly] });
    expect(error.message).not.toMatch(/ya29|evil|secret/);
  });

  it.each(["insufficientFilePermissions", "userRateLimitExceeded", "accessNotConfigured"])(
    "is not read into a %s refusal",
    (reason) => {
      expect(refusal({ error: { errors: [{ reason }] } })).toBeUndefined();
    },
  );

  it("is only ever a 403", () => {
    expect(refusal({ error: { errors: [{ reason: "insufficientPermissions" }] } }, {}, 401)).toBeUndefined();
  });

  it("leaves other proxy failures as they were", async () => {
    const body = JSON.stringify({ error: { errors: [{ reason: "insufficientFilePermissions" }] } });
    await expect(readGoogleProxyError(new Response(body, { status: 403 }))).resolves.toMatchObject({
      status: 403,
      message: body,
      code: undefined,
    });
    await expect(readGoogleProxyError(new Response("", { status: 500 }))).resolves.toMatchObject({
      message: "provider request failed with HTTP 500",
    });
  });
});
