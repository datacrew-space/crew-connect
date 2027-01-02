// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../../catalog-store.ts";
import type { ConnectionService, ConnectionSummary } from "../../connection-service.ts";
import type { ActionPolicyDecision, ActionPolicySnapshot } from "../../core/action-policy.ts";
import type { ExecutionFailureKind } from "../../core/execution-error.ts";
import type { RuntimeExecutionOptions } from "../../core/runtime-execution.ts";
import type {
  ActionDefinition,
  RuntimeLogger,
  ExecutionContext,
  ExecutionResult,
  TransitFileWriter,
} from "../../core/types.ts";
import type { AppGrant, ExecutionTarget } from "../../execution-target.ts";
import type { MarketplaceService } from "../../marketplace/marketplace-service.ts";
import type { OwnerId } from "../../owner.ts";
import type { IProviderLoader } from "../../providers/provider-loader.ts";
import type { SaasExecutionService } from "../../saas/saas-execution-service.ts";
import type { IRunLogStore, RunLog, RunLogCaller, RunLogListInput, RunLogPage } from "../storage/runtime-store.ts";

import { ConnectionError } from "../../connection-error.ts";
import { optionalRecord } from "../../core/cast.ts";
import { connectionExecutionError, ExecutionError, ExecutionPolicyError } from "../../core/execution-error.ts";
import { executeAction as executeProviderAction } from "../../core/execution.ts";
import { withRuntimeExecution } from "../../core/runtime-execution.ts";
import { withTokenRenewal } from "../../core/token-renewal.ts";
import { resolveExecutionTarget } from "../../execution-target.ts";
import {
  ProviderDispatchRequestError,
  toProviderExecutionError,
  withProviderHttpDispatchResult,
} from "../../providers/provider-runtime.ts";
import { SaasError, saasExecutionFailureKind } from "../../saas/saas-client.ts";
import { safeRunLogError, summarizeForRunLog } from "./run-log-summary.ts";

export interface ActionRunnerOptions extends RuntimeExecutionOptions {
  catalog: CatalogStore;
  providerLoader: IProviderLoader;
  connections: ConnectionService;
  runs: IRunLogStore;
  transitFiles?: TransitFileWriter;
  logger?: RuntimeLogger;
  marketplace?: MarketplaceService;
  saas?: SaasExecutionService;
}

export interface RunActionInput {
  /** Whose connections the action may use, and who the run record belongs to. */
  owner: OwnerId;
  actionId: string;
  input: unknown;
  caller: RunLogCaller;
  connectionName?: string;
  connectionId?: string;
  policy: ActionPolicySnapshot;
  runtimeTokenId?: string;
  /** Set for a run made with an app key. */
  appGrant?: AppGrant;
  signal?: AbortSignal;
}

export interface ActionRunResult {
  executionId: string;
  auditPersisted: boolean;
  remoteExecutionId?: string;
  failureKind?: ExecutionFailureKind;
  retryAfter?: string;
  result: ExecutionResult;
  connection?: ConnectionSummary;
}

/**
 * Shared execution boundary for HTTP, MCP, and future local callers.
 */
export class ActionRunner {
  private readonly options: ActionRunnerOptions;

  constructor(options: ActionRunnerOptions) {
    this.options = options;
  }

  async run(input: RunActionInput): Promise<ActionRunResult | undefined> {
    const action = this.options.catalog.actionsById.get(input.actionId);
    return withRuntimeExecution(
      this.options,
      { operation: "action", service: action?.service, actionId: action?.id },
      () => this.runAction(input),
    );
  }

  private async runAction(input: RunActionInput): Promise<ActionRunResult | undefined> {
    const action = this.options.catalog.actionsById.get(input.actionId);
    if (!action) {
      this.options.logger?.warn(
        {
          actionId: input.actionId,
          caller: input.caller,
          errorCode: "unknown_action",
        },
        "action run rejected",
      );
      return undefined;
    }

    const executionId = crypto.randomUUID();
    const logContext = {
      actionId: action.id,
      service: action.service,
      caller: input.caller,
      executionId,
    };
    this.options.logger?.info(logContext, "action run started");
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    let policy: ActionPolicyDecision = input.policy.evaluate(action);
    let connection: ExecutionTarget | undefined;
    let result: ExecutionResult;
    let remoteExecutionId: string | undefined;
    let failureKind: ExecutionFailureKind | undefined;
    let retryAfter: string | undefined;
    if (!policy.allowed) {
      result = { ok: false, error: { code: policy.code, message: policy.message } };
    } else if (input.signal?.aborted) {
      result = cancelledExecutionResult();
    } else {
      try {
        connection = await resolveExecutionTarget({
          connections: this.options.connections,
          owner: input.owner,
          service: action.service,
          connectionName: input.connectionName,
          connectionId: input.connectionId,
          operation: "action",
          actionId: action.id,
          marketplace: this.options.marketplace,
          policy: input.policy,
          appGrant: input.appGrant,
          signal: input.signal,
        });
        const executor =
          action.execution.locallyExecutable && connection.kind === "local"
            ? await this.options.providerLoader.loadActionExecutor(
                action.service,
                action.id,
                this.options.catalog.providers.find((provider) => provider.service === action.service)?.displayName,
              )
            : undefined;
        input.signal?.throwIfAborted();
        const saasReference = connection.kind === "saas" ? connection.reference : undefined;
        const resolvedConnection = connection;
        result = await withProviderHttpDispatchResult(
          {
            operation: "action",
            service: action.service,
            actionId: action.id,
            executionId,
            connectionId: connection.summary?.id,
            connectionName: connection.summary?.connectionName,
          },
          async () => {
            const definition = await this.options.catalog.getAction(action.id);
            if (!definition) throw new ExecutionError("unknown_action", `Unknown action: ${action.id}`, "not_found");
            input.signal?.throwIfAborted();
            const renewal = resolvedConnection.kind === "local" ? resolvedConnection.renewal : undefined;
            return withTokenRenewal(renewal, () =>
              executeProviderAction(
                definition,
                saasReference
                  ? async (actionInput) => {
                      if (!this.options.saas)
                        throw new SaasError("oauth_source_unavailable", "SaaS execution is unavailable.", 503);
                      const remote = await this.options.saas.executeAction(
                        saasReference,
                        action.service,
                        action.id,
                        actionInput,
                        input.signal,
                      );
                      remoteExecutionId = remote.executionId;
                      return { ok: true, output: remote.output };
                    }
                  : resolvedConnection.kind === "marketplace"
                    ? (actionInput) => this.options.marketplace!.execute(action.id, actionInput, input.signal)
                    : executor,
                input.input,
                this.createExecutionContext(
                  resolvedConnection.kind === "local" ? resolvedConnection.getCredential : async () => undefined,
                  input.signal,
                ),
              ),
            );
          },
          this.options.providerHttpDispatch,
        );
        const renewal = connection.kind === "local" ? connection.renewal : undefined;
        if (renewal) {
          result = renewal.explain(result);
        }
        if (input.signal?.aborted) {
          result = cancelledExecutionResult();
        } else if (!result.ok && renewal?.failure) {
          failureKind = connectionExecutionError(renewal.failure).kind;
        }
      } catch (error) {
        if (input.signal?.aborted) {
          result = cancelledExecutionResult();
        } else if (error instanceof ExecutionError) {
          failureKind = error.kind;
          if (error instanceof ExecutionPolicyError) policy = error.decision;
          result = { ok: false, error: { code: error.code, message: error.message } };
        } else if (error instanceof SaasError) {
          remoteExecutionId = error.remoteExecutionId;
          failureKind = saasExecutionFailureKind(error);
          retryAfter = error.retryAfter;
          result = { ok: false, error: { code: error.code, message: error.message } };
        } else if (error instanceof ProviderDispatchRequestError) {
          result = toProviderExecutionError(error, error.message);
        } else {
          result =
            error instanceof ConnectionError
              ? { ok: false, error: { code: error.code, message: error.message } }
              : {
                  ok: false,
                  error: { code: "internal_error", message: "Action execution failed unexpectedly." },
                };
        }
      }
    }
    const completedAtMs = Date.now();
    const durationMs = completedAtMs - startedAtMs;
    result = explainScopeRefusal(result, action, connection?.summary?.profile.grantedScopes);
    const auditError = safeRunLogError(result.error);
    const runLog: RunLog = {
      owner: input.owner,
      id: executionId,
      remoteExecutionId,
      service: action.service,
      actionId: input.actionId,
      caller: input.caller,
      startedAt,
      completedAt: new Date(completedAtMs).toISOString(),
      durationMs,
      ok: result.ok,
      connectionId: connection?.summary?.id,
      connectionProfile: connection?.summary?.profile,
      runtimeTokenId: input.runtimeTokenId,
      app: input.appGrant?.app,
      policy,
      inputSummary: summarizeForRunLog(input.input),
      outputSummary: result.ok ? summarizeForRunLog(result.output) : undefined,
      ...auditError,
    };

    let auditPersisted = false;
    try {
      const write = await this.options.runs.add(runLog);
      auditPersisted = true;
      if (!write.retentionApplied) {
        this.options.logger?.warn({ ...logContext, auditPersisted }, "run audit retention failed");
      }
    } catch {
      this.options.logger?.warn({ ...logContext, auditPersisted }, "run audit persistence failed");
    }

    const completedLogContext = {
      ...logContext,
      remoteExecutionId,
      connectionId: connection?.summary?.id,
      durationMs,
      ok: result.ok,
      errorCode: result.error?.code,
      auditPersisted,
    };
    if (result.ok) {
      this.options.logger?.info(completedLogContext, "action run completed");
    } else if (result.error?.code === "execution_cancelled") {
      this.options.logger?.info(completedLogContext, "action run cancelled");
    } else {
      this.options.logger?.warn(completedLogContext, "action run failed");
    }

    return {
      executionId,
      remoteExecutionId,
      failureKind,
      retryAfter,
      auditPersisted,
      result,
      connection: connection?.summary,
    };
  }

  listRuns(owner: OwnerId, input?: RunLogListInput): Promise<RunLogPage> {
    return this.options.runs.list(owner, input);
  }

  getRun(owner: OwnerId, id: string): Promise<RunLog | undefined> {
    return this.options.runs.get(owner, id);
  }

  private createExecutionContext(
    getCredential: ExecutionContext["getCredential"],
    signal: AbortSignal | undefined,
  ): ExecutionContext {
    const context: ExecutionContext = {
      getCredential,
      signal,
      logger: this.options.logger,
    };
    if (this.options.transitFiles) {
      context.transitFiles = this.options.transitFiles;
    }
    return context;
  }
}

function cancelledExecutionResult(): ExecutionResult {
  return {
    ok: false,
    error: {
      code: "execution_cancelled",
      message: "Action execution was cancelled.",
    },
  };
}

/**
 * When Google refuses for a missing scope without naming it, say which scopes the action declares that the grant
 * lacks. It is our declaration, not Google's answer, and the message says so.
 */
function explainScopeRefusal(
  result: ExecutionResult,
  action: Pick<ActionDefinition, "requiredScopes" | "alternativeScopes">,
  grantedScopes: readonly string[] | undefined,
): ExecutionResult {
  if (result.ok || result.error?.code !== "insufficient_scope") return result;
  const details = optionalRecord(optionalRecord(result.error.details)?.details);
  if (!Array.isArray(details?.acceptedScopes) || details.acceptedScopes.length > 0) return result;
  if (action.requiredScopes.length === 0) return result;

  const granted = new Set(grantedScopes ?? []);
  const sets = [action.requiredScopes, ...(action.alternativeScopes ?? [])];
  const missing = sets.map((scopes) => scopes.filter((scope) => !granted.has(scope))).filter((set) => set.length > 0);
  if (missing.length === 0) return result;
  const options = [...new Set(missing.map((set) => set.join(" and ")))].join("; or ");
  return {
    ...result,
    error: {
      ...result.error,
      message: `${result.error.message} Going by this action's declaration, not Google's answer, the connection lacks: ${options}.`,
    },
  };
}
