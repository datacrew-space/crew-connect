import type { OwnerId } from "../owner.ts";
// Added for crew-connect. See NOTICE.md.
import type { Hono } from "hono";

import { migratedOwnerId } from "../owner.ts";
import { ownerHeader } from "./api/request-owner.ts";

/**
 * Makes a test app name an owner on every request that names none, as an admin client has to. Stored runtime
 * tokens carry their own owner and ignore the header. Tests of requests without an owner use the app directly.
 */
export function actingForOwner<App extends Pick<Hono, "request">>(app: App, owner: OwnerId = migratedOwnerId): App {
  const request = app.request.bind(app);
  app.request = (...[input, init, env, executionContext]: Parameters<Hono["request"]>) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has(ownerHeader)) headers.set(ownerHeader, owner);
    return request(input, { ...init, headers }, env, executionContext);
  };
  return app;
}
