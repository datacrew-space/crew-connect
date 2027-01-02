// Added for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../../catalog-store.ts";
import type { ConnectionService } from "../../connection-service.ts";
import type { StoredConnection, StoredLocalConnection } from "../../connection-store.ts";
import type { RuntimeLogger } from "../../core/types.ts";
import type { AppGrant } from "../../execution-target.ts";
import type { OwnerId } from "../../owner.ts";
import type { AppApproval, ClientApp, IClientAppStore, LinkedApproval } from "../storage/client-app-store.ts";

import { randomBytes } from "node:crypto";
import { ConnectionError } from "../../connection-error.ts";
import { defaultConnectionName, normalizeConnectionName } from "../../connection-service.ts";
import { verifiedAccountId } from "../storage/client-app-store.ts";
import { hashRuntimeToken } from "../storage/runtime-token-service.ts";

export const appKeyPrefix = "oca_";
const maxNameLength = 80;
/** More than a person can read through on the approval page is too many. It also bounds the link's length. */
const maxActions = 50;
/** Control, line and text-direction characters, which would let a name pretend to be more than a name. */
const unprintable = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

export class ClientAppError extends Error {
  readonly code: "invalid_input" | "app_keys_unavailable" | "app_not_found" | "approval_not_found";

  constructor(code: ClientAppError["code"], message: string) {
    super(message);
    this.name = "ClientAppError";
    this.code = code;
  }

  get status(): 400 | 403 | 404 {
    if (this.code === "invalid_input") return 400;
    return this.code === "app_keys_unavailable" ? 403 : 404;
  }
}

export interface ClientAppServiceOptions {
  store: IClientAppStore;
  connections: ConnectionService;
  catalog: CatalogStore;
  /** App keys work only where an administrator token guards the routes that manage them. */
  adminTokenConfigured: boolean;
  logger?: RuntimeLogger;
}

/** One app's request to run one action for one person. */
export interface AppUse {
  app: ClientApp;
  owner: OwnerId;
  service: string;
  connectionName?: string;
  connectionId?: string;
  actionId: string;
  scheduled: boolean;
}

/** The apps that may ask for a connection, and what each person let them do. */
export class ClientAppService {
  private readonly options: ClientAppServiceOptions;

  constructor(options: ClientAppServiceOptions) {
    this.options = options;
  }

  /** Register an app. The key is returned this once. */
  async register(name: string): Promise<ClientApp & { key: string }> {
    if (!this.options.adminTokenConfigured) {
      throw new ClientAppError("app_keys_unavailable", "Configure an admin token to register apps.");
    }
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > maxNameLength || unprintable.test(trimmed)) {
      throw new ClientAppError("invalid_input", `name must be 1 to ${maxNameLength} printable characters.`);
    }
    const app: ClientApp = { id: crypto.randomUUID(), name: trimmed, createdAt: new Date().toISOString() };
    const key = `${appKeyPrefix}${randomBytes(32).toString("base64url")}`;
    await this.options.store.createApp(app, hashRuntimeToken(key));
    this.options.logger?.info({ appId: app.id }, "app registered");
    return { ...app, key };
  }

  list(): Promise<ClientApp[]> {
    return this.options.store.listApps();
  }

  async authenticate(key: string): Promise<ClientApp | undefined> {
    if (!this.options.adminTokenConfigured || !key.startsWith(appKeyPrefix)) return undefined;
    return this.options.store.findAppByKeyHash(hashRuntimeToken(key));
  }

  async requireApp(id: string): Promise<ClientApp> {
    const app = await this.options.store.getApp(id);
    if (!app) throw new ClientAppError("app_not_found", "App not found.");
    return app;
  }

  async remove(id: string): Promise<void> {
    if (!(await this.options.store.deleteApp(id))) throw new ClientAppError("app_not_found", "App not found.");
    this.options.logger?.info({ appId: id }, "app removed");
  }

  /** The actions an approval may name: at least one, each an exact action of the service. */
  checkActions(service: string, actions: readonly string[]): string[] {
    const checked = [...new Set(actions)];
    if (checked.length === 0 || checked.length > maxActions) {
      throw new ClientAppError("invalid_input", `actions must name 1 to ${maxActions} actions.`);
    }
    for (const actionId of checked) {
      if (this.options.catalog.actionsById.get(actionId)?.service !== service) {
        throw new ClientAppError("invalid_input", `${service} has no action ${actionId}.`);
      }
    }
    return checked;
  }

  /** The owner's connection under this name, when it is one an app can be approved for. */
  async findApprovable(
    owner: OwnerId,
    service: string,
    connectionName: string,
  ): Promise<StoredLocalConnection | undefined> {
    return approvable(await this.options.connections.findStoredConnection(owner, service, connectionName));
  }

  /** Save what a person agreed to. False when the app or the connection changed under it. */
  async approve(
    appId: string,
    connection: StoredLocalConnection,
    actions: string[],
    scheduled: boolean,
  ): Promise<boolean> {
    const approval: AppApproval = {
      id: crypto.randomUUID(),
      appId,
      owner: connection.owner,
      connectionId: connection.id,
      service: connection.service,
      connectionName: connection.connectionName,
      accountId: verifiedAccountId(connection.credential),
      actions: this.checkActions(connection.service, actions),
      scheduled,
      createdAt: new Date().toISOString(),
    };
    const saved = await this.options.store.saveApproval(approval, connection.revision);
    if (saved) this.options.logger?.info({ appId, approvalId: approval.id }, "app approved");
    return saved;
  }

  /** Approve the app a sign-in was made through, if the connection still holds what that sign-in stored. */
  async approveLinked(
    owner: OwnerId,
    connectionId: string,
    authorizationId: string,
    { appId, actions, scheduled }: LinkedApproval,
  ): Promise<void> {
    const connection = approvable(await this.findById(owner, connectionId));
    if (
      connection?.credential.authType !== "oauth2" ||
      connection.credential.metadata.oauthAuthorizationId !== authorizationId ||
      !(await this.approve(appId, connection, actions, scheduled))
    ) {
      this.options.logger?.warn({ appId }, "linked app not approved");
    }
  }

  /**
   * The grant for one request, or undefined. It says nothing of why: an unknown person, a missing connection and
   * an action nobody approved are answered alike.
   */
  async authorize(use: AppUse): Promise<AppGrant | undefined> {
    const connection = approvable(await this.selectConnection(use));
    if (!connection || connection.service !== use.service) return undefined;
    const approval = await this.options.store.findApproval(use.app.id, use.owner, connection.id);
    if (
      !approval ||
      !approval.actions.includes(use.actionId) ||
      (use.scheduled && !approval.scheduled) ||
      approval.accountId !== verifiedAccountId(connection.credential)
    ) {
      return undefined;
    }
    return {
      app: { id: use.app.id, name: use.app.name },
      connectionId: connection.id,
      accountId: approval.accountId,
      scheduled: use.scheduled,
      confirm: async () =>
        (await this.options.store.findApproval(use.app.id, use.owner, connection.id))?.id === approval.id,
    };
  }

  listApprovals(owner?: OwnerId): Promise<AppApproval[]> {
    return this.options.store.listApprovals(owner);
  }

  /** Withdraw one approval: the owner's own, or any for the administrator, who names no owner. */
  async withdraw(approvalId: string, owner?: OwnerId): Promise<void> {
    if (!(await this.options.store.deleteApproval(approvalId, owner))) {
      throw new ClientAppError("approval_not_found", "Approval not found.");
    }
    this.options.logger?.info({ approvalId }, "app approval withdrawn");
  }

  private async selectConnection(use: AppUse): Promise<StoredConnection | undefined> {
    try {
      if (use.connectionId === undefined) {
        const name = normalizeConnectionName(use.connectionName ?? defaultConnectionName);
        return await this.options.connections.findStoredConnection(use.owner, use.service, name);
      }
      const connection = await this.findById(use.owner, use.connectionId);
      const named = use.connectionName;
      return named === undefined || connection?.connectionName === normalizeConnectionName(named)
        ? connection
        : undefined;
    } catch (error) {
      // A name no connection can have is one more way to name none.
      if (error instanceof ConnectionError && error.code === "invalid_connection_name") return undefined;
      throw error;
    }
  }

  private async findById(owner: OwnerId, id: string): Promise<StoredConnection | undefined> {
    try {
      return await this.options.connections.getStoredConnection(owner, id);
    } catch (error) {
      if (error instanceof ConnectionError && error.code === "connection_not_found") return undefined;
      throw error;
    }
  }
}

/** Only a connection this service holds the credential of can be approved. */
function approvable(connection: StoredConnection | undefined): StoredLocalConnection | undefined {
  if (!connection || connection.source === "saas" || connection.credential.authType === "no_auth") return undefined;
  return connection;
}
