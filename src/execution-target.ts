// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ConnectionService, ConnectionSummary, ManagedConnectionSummary } from "./connection-service.ts";
import type { SaasConnectionReference } from "./connection-store.ts";
import type { ActionPolicySnapshot } from "./core/action-policy.ts";
import type { ExecutionContext } from "./core/types.ts";
import type { MarketplaceService } from "./marketplace/marketplace-service.ts";
import type { OwnerId } from "./owner.ts";

import { ConnectionError } from "./connection-error.ts";
import { connectionExecutionError, ExecutionError, ExecutionPolicyError } from "./core/execution-error.ts";
import { TokenRenewal } from "./core/token-renewal.ts";

export type ExecutionTarget =
  | {
      kind: "local";
      summary?: ConnectionSummary;
      getCredential: ExecutionContext["getCredential"];
      /** Present for a Google OAuth connection that can be refreshed when its token is refused. */
      renewal?: TokenRenewal;
    }
  | { kind: "saas"; summary: ManagedConnectionSummary; reference: SaasConnectionReference }
  | { kind: "marketplace"; summary: ConnectionSummary };

/** What lets one app's request use one connection. A request from an app is refused without a matching one. */
export interface AppGrant {
  app: { id: string; name: string };
  connectionId: string;
  /** The provider account the person approved, or null when the provider gives no verified one. */
  accountId: string | null;
  /** Whether the app marked the request as a scheduled job's. */
  scheduled: boolean;
  /** Whether the approval still stands, asked again once the credential has been read. */
  confirm(): Promise<boolean>;
}

/** The one refusal an app gets, whatever was missing. */
export const appApprovalRefusal = {
  code: "app_approval_required",
  message: "This app has no approval for this request.",
} as const;

interface ResolveExecutionTargetInput {
  connections: Pick<ConnectionService, "getConnectionSummary" | "resolveConnection">;
  owner: OwnerId;
  service: string;
  connectionName?: string;
  connectionId?: string;
  operation: "action" | "proxy" | "trigger";
  actionId?: string;
  marketplace?: MarketplaceService;
  policy?: ActionPolicySnapshot;
  /** Set for a request made with an app key, and the only connection such a request may use. */
  appGrant?: AppGrant;
  signal?: AbortSignal;
}

/** Authorize before credential refresh and recheck the resolved identity before dispatch. */
export function resolveExecutionTarget(
  input: ResolveExecutionTargetInput & { operation: "trigger" },
): Promise<Extract<ExecutionTarget, { kind: "local" }>>;
export function resolveExecutionTarget(
  input: ResolveExecutionTargetInput & { operation: "proxy" },
): Promise<Exclude<ExecutionTarget, { kind: "marketplace" }>>;
export function resolveExecutionTarget(input: ResolveExecutionTargetInput): Promise<ExecutionTarget>;
export async function resolveExecutionTarget(input: ResolveExecutionTargetInput): Promise<ExecutionTarget> {
  const authorize = (summary: ConnectionSummary | undefined): void => {
    const grant = input.appGrant;
    // Before the no_auth exemption: an approval names a connection, so there is nothing else an app may use.
    if (
      grant &&
      (summary?.id !== grant.connectionId ||
        (grant.accountId !== null && summary.profile.accountId !== grant.accountId))
    ) {
      throw new ExecutionError(appApprovalRefusal.code, appApprovalRefusal.message, "forbidden");
    }
    if (input.operation !== "trigger" && summary?.authType === "no_auth") return;
    const decision = input.policy?.evaluateConnection(summary?.id);
    if (decision && !decision.allowed) throw new ExecutionPolicyError(decision);
  };
  try {
    input.signal?.throwIfAborted();
    const summary = await input.connections.getConnectionSummary(
      input.owner,
      input.service,
      input.connectionName,
      input.connectionId,
    );
    input.signal?.throwIfAborted();
    authorize(summary);
    const connection = await input.connections.resolveConnection(
      input.owner,
      input.service,
      input.connectionName,
      input.connectionId,
    );
    input.signal?.throwIfAborted();
    authorize(connection.summary);
    // A withdrawal or a reconnect ends the approval, so one that still stands was not overtaken by either.
    if (input.appGrant && (connection.source !== "local" || !(await input.appGrant.confirm()))) {
      throw new ExecutionError(appApprovalRefusal.code, appApprovalRefusal.message, "forbidden");
    }
    if (input.operation === "trigger" && connection.source !== "local") {
      throw new ExecutionError(
        "trigger_source_not_supported",
        "Triggers require a local connection; this connection source is not supported.",
        "unsupported",
      );
    }
    switch (connection.source) {
      case "local": {
        // Triggers pin the connection revision before they run, so their tokens are not renewed here.
        const renewal =
          input.operation !== "trigger" && connection.renewToken && connection.credential?.authType === "oauth2"
            ? new TokenRenewal(connection.credential, connection.renewToken)
            : undefined;
        return {
          kind: "local",
          summary: connection.summary,
          getCredential: async (service) =>
            service === input.service ? (renewal?.credential ?? connection.credential) : undefined,
          renewal,
        };
      }
      case "saas":
        return { kind: "saas", summary: connection.summary, reference: connection.reference };
      case "marketplace":
        if (input.operation === "proxy")
          throw new ExecutionError(
            "proxy_not_supported",
            "Marketplace connections do not support proxy execution.",
            "unsupported",
          );
        if (!input.actionId || !input.marketplace?.supportsAction(input.actionId)) {
          throw new ExecutionError(
            "connection_not_found",
            "The selected Marketplace connection does not support this action.",
            "not_found",
          );
        }
        return { kind: "marketplace", summary: connection.summary };
    }
  } catch (error) {
    if (error instanceof ConnectionError) {
      if (error.code === "connection_not_found") authorize(undefined);
      throw connectionExecutionError(error);
    }
    throw error;
  }
}
