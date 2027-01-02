// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../../catalog-store.ts";
import type { ActionPolicySnapshot } from "../../core/action-policy.ts";
import type { AppGrant } from "../../execution-target.ts";
import type { OwnerId } from "../../owner.ts";
import type { ActionRunner } from "../actions/action-runner.ts";
import type { ClientAppService } from "../client-apps/client-app-service.ts";
import type { ProxyRunner } from "../proxy/proxy-runner.ts";
import type { IIdempotencyStore } from "../storage/idempotency-store.ts";
import type { RuntimeGrant } from "../storage/runtime-token-service.ts";
import type { RuntimeActionHttpResult } from "./runtime-api.ts";
import type { Context } from "hono";

import { Hono } from "hono";
import { ConnectionError } from "../../connection-error.ts";
import { defaultConnectionName } from "../../connection-service.ts";
import { optionalString } from "../../core/cast.ts";
import { appApprovalRefusal } from "../../execution-target.ts";
import {
  ActionInputDepthError,
  createIdempotencyExpiry,
  hashActionRequest,
  hashIdempotencyKey,
  readIdempotencyKey,
} from "../actions/action-idempotency.ts";
import { readAppCaller, readRuntimeGrant } from "./auth.ts";
import { HttpRequestError, readConnectionName, readJsonBody } from "./http-utils.ts";
import { ownerHeader, readOwnerValue, readRequestOwner } from "./request-owner.ts";
import {
  mapConnectionErrorStatus,
  serializeProxyFailure,
  serializeRuntimeActionResult,
  serializeRuntimeFailure,
  unknownActionFailure,
  writeRuntimeActionHttpResult,
  writeRuntimeFailure,
  writeRuntimeSuccess,
} from "./runtime-api.ts";

export interface RuntimeExecutionRoutesOptions {
  catalog: CatalogStore;
  actions: ActionRunner;
  idempotency: IIdempotencyStore;
  proxyRunner: ProxyRunner;
  clientApps?: ClientAppService;
  getPolicySnapshot: (context: Context) => Promise<ActionPolicySnapshot>;
}

/** How an app marks a scheduled job's request. Any value but `false` counts as marked. */
export const scheduledHeader = "x-oo-connector-scheduled";

/** Action execution and proxy dispatch routes under /v1. */
export function createRuntimeExecutionRoutes({
  catalog,
  actions,
  idempotency,
  proxyRunner,
  clientApps,
  getPolicySnapshot,
}: RuntimeExecutionRoutesOptions): Hono {
  const app = new Hono();

  const executeRuntimeAction = async (
    owner: OwnerId,
    actionId: string,
    input: unknown,
    connectionName: string | undefined,
    policy: ActionPolicySnapshot,
    runtimeGrant: RuntimeGrant | undefined,
    signal: AbortSignal | undefined,
    connectionId?: string,
    appGrant?: AppGrant,
  ): Promise<RuntimeActionHttpResult> => {
    try {
      const run = await actions.run({
        owner,
        actionId,
        input,
        caller: "http",
        connectionName,
        connectionId,
        policy,
        runtimeTokenId: runtimeGrant?.tokenId,
        appGrant,
        signal,
      });
      if (!run) {
        return serializeRuntimeFailure(unknownActionFailure(actionId));
      }

      return serializeRuntimeActionResult({
        actionId,
        executionId: run.executionId,
        remoteExecutionId: run.remoteExecutionId,
        failureKind: run.failureKind,
        retryAfter: run.retryAfter,
        auditPersisted: run.auditPersisted,
        result: run.result,
      });
    } catch (error) {
      if (error instanceof ConnectionError) {
        return serializeRuntimeFailure({
          status: mapConnectionErrorStatus(error),
          errorCode: error.code,
          message: error.message,
          meta: { actionId },
        });
      }

      throw error;
    }
  };

  app.post("/actions/:actionId", async (context) => {
    const actionId = context.req.param("actionId");
    const action = catalog.actionsById.get(actionId);
    if (!action) {
      return writeRuntimeFailure(context, unknownActionFailure(actionId));
    }

    // Only this route takes an owner from an app, and only to look for that person's approval of it.
    const appCaller = readAppCaller(context);
    const owner = appCaller ? readOwnerValue(context.req.header(ownerHeader)) : readRequestOwner(context);
    const body = await readJsonBody(context);
    const input = body.input ?? {};
    const connectionName = readConnectionName(context, body);
    const connectionId = optionalString(context.req.header("x-oo-connector-app-id"));
    const runtimeGrant = readRuntimeGrant(context);
    let appGrant: AppGrant | undefined;
    if (appCaller) {
      // Before the policy and before a saved answer is looked up, so a withdrawal takes effect at once.
      const scheduled = context.req.header(scheduledHeader);
      appGrant = await clientApps?.authorize({
        app: appCaller,
        owner,
        service: action.service,
        connectionName,
        connectionId,
        actionId,
        scheduled: scheduled !== undefined && scheduled !== "false",
      });
      if (!appGrant) {
        return writeRuntimeFailure(context, {
          status: 403,
          errorCode: appApprovalRefusal.code,
          message: appApprovalRefusal.message,
          meta: { actionId },
        });
      }
    }
    let policy: ActionPolicySnapshot;
    try {
      policy = await getPolicySnapshot(context);
    } catch {
      return writeRuntimeFailure(context, {
        status: 500,
        errorCode: "internal_error",
        message: "Runtime policy is unavailable.",
        meta: { actionId },
      });
    }
    if (!policy.evaluate(action).allowed) {
      return writeRuntimeActionHttpResult(
        context,
        await executeRuntimeAction(
          owner,
          actionId,
          input,
          connectionName,
          policy,
          runtimeGrant,
          context.req.raw.signal,
          connectionId,
          appGrant,
        ),
      );
    }
    const idempotencyKey = readIdempotencyKey(context.req.header("idempotency-key"));
    if (!idempotencyKey.ok) {
      return writeRuntimeFailure(context, {
        status: 400,
        errorCode: "invalid_input",
        message: idempotencyKey.message,
        meta: { actionId },
      });
    }

    if (!idempotencyKey.key) {
      return writeRuntimeActionHttpResult(
        context,
        await executeRuntimeAction(
          owner,
          actionId,
          input,
          connectionName,
          policy,
          runtimeGrant,
          context.req.raw.signal,
          connectionId,
          appGrant,
        ),
      );
    }

    const now = new Date();
    // Each app has keys of its own. No header value holds a line break, so no other caller reaches them.
    const keyHash = hashIdempotencyKey(appCaller ? `app ${appCaller.id}\n${idempotencyKey.key}` : idempotencyKey.key);
    let requestHash: string;
    try {
      requestHash = hashActionRequest({
        actionId,
        connectionName: connectionName ?? defaultConnectionName,
        connectionId,
        input,
        runtimeTokenId: runtimeGrant?.tokenId,
        appGrant,
      });
    } catch (error) {
      if (!(error instanceof ActionInputDepthError)) {
        throw error;
      }
      return writeRuntimeFailure(context, {
        status: 400,
        errorCode: "invalid_input",
        message: error.message,
        meta: { actionId },
      });
    }
    const claimId = crypto.randomUUID();
    const claim = await idempotency.claim({
      owner,
      keyHash,
      requestHash,
      claimId,
      now: now.toISOString(),
      expiresAt: createIdempotencyExpiry(now),
    });

    if (claim.kind === "conflict") {
      return writeRuntimeFailure(context, {
        status: 409,
        errorCode: "idempotency_key_conflict",
        message: "Idempotency-Key has already been used with a different request.",
        meta: { actionId },
      });
    }
    if (claim.kind === "in_progress") {
      return writeRuntimeFailure(context, {
        status: 409,
        errorCode: "idempotency_request_in_progress",
        message: "A request with this Idempotency-Key is still in progress.",
        meta: { actionId },
      });
    }
    if (claim.kind === "completed") {
      return writeRuntimeActionHttpResult(context, claim.response);
    }

    const result = await executeRuntimeAction(
      owner,
      actionId,
      input,
      connectionName,
      policy,
      runtimeGrant,
      context.req.raw.signal,
      connectionId,
      appGrant,
    );
    const completed = await idempotency.complete({
      owner,
      keyHash,
      requestHash,
      claimId,
      response: result,
      expiresAt: createIdempotencyExpiry(new Date()),
    });
    if (!completed) {
      throw new Error("Idempotency claim was replaced before completion.");
    }

    return writeRuntimeActionHttpResult(context, result);
  });

  app.post("/proxy/:service", async (context) => {
    const owner = readRequestOwner(context);
    const service = context.req.param("service");
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(context);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        return writeRuntimeFailure(context, {
          status: error.status,
          errorCode: error.code,
          message: error.message,
          meta: { service },
        });
      }

      throw error;
    }

    let policy: ActionPolicySnapshot;
    try {
      policy = await getPolicySnapshot(context);
    } catch {
      return writeRuntimeFailure(context, {
        status: 500,
        errorCode: "internal_error",
        message: "Runtime policy is unavailable.",
        meta: { service },
      });
    }
    const result = await proxyRunner.run({
      owner,
      service,
      input: body,
      connectionName: readConnectionName(context, body),
      connectionId: optionalString(context.req.header("x-oo-connector-app-id")),
      policy,
      signal: context.req.raw.signal,
    });
    if (result.ok) {
      return writeRuntimeSuccess(context, result.response, result.meta);
    }

    return writeRuntimeFailure(context, serializeProxyFailure(result));
  });

  return app;
}
