import type { ClientAppService } from "../client-apps/client-app-service.ts";
// Added for crew-connect. See NOTICE.md.
import type { AppApproval } from "../storage/client-app-store.ts";

import { Hono } from "hono";
import { requiredRawString } from "../../core/cast.ts";
import { ClientAppError } from "../client-apps/client-app-service.ts";
import { HttpRequestError, readJsonBody } from "./http-utils.ts";

/** Registering apps and withdrawing their approvals. Administrator only. */
export function createClientAppRoutes(clientApps: ClientAppService): Hono {
  const app = new Hono();

  app.onError((error, context) => {
    if (!(error instanceof ClientAppError)) throw error;
    return context.json({ error: { code: error.code, message: error.message } }, error.status);
  });

  app.get("/api/client-apps", async (context) => context.json({ apps: await clientApps.list() }));

  app.post("/api/client-apps", async (context) => {
    const body = await readJsonBody(context);
    const invalid = (message: string): HttpRequestError => new HttpRequestError("invalid_input", `${message}.`);
    return context.json(await clientApps.register(requiredRawString(body.name, "name", invalid)));
  });

  app.delete("/api/client-apps/:id", async (context) => {
    await clientApps.remove(context.req.param("id"));
    return context.json({ success: true });
  });

  app.get("/api/app-approvals", async (context) =>
    context.json({ approvals: (await clientApps.listApprovals()).map(serializeApproval) }),
  );

  app.delete("/api/app-approvals/:id", async (context) => {
    await clientApps.withdraw(context.req.param("id"));
    return context.json({ success: true });
  });

  return app;
}

/** The provider account id stays in the store. */
function serializeApproval({ accountId: _accountId, owner, ...approval }: AppApproval) {
  return { ...approval, ownerId: owner };
}
