// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../catalog-store.ts";
import type { ActionPolicyService } from "../core/action-policy.ts";
import type { ProviderHttpDispatchOptions } from "../core/provider-http-dispatch.ts";
import type { ProviderNetworkPolicy } from "../core/provider-network-policy.ts";
import type { RuntimeLogger, TransitFileUpload } from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { RuntimeJwtVerifier } from "./api/runtime-jwt.ts";
import type { ITransitFileService } from "./files/transit-file-store.ts";
import type { ISecretCodec } from "./secrets/secret-codec-core.ts";
import type { RuntimeDatabase } from "./storage/runtime-database.ts";
import type { Hono } from "hono";

import { ConnectionService } from "../connection-service.ts";
import { ActionPolicyService as ExecutionPolicyService } from "../core/action-policy.ts";
import { withRuntimeExecution } from "../core/runtime-execution.ts";
import { MarketplaceService } from "../marketplace/marketplace-service.ts";
import { OAuthClientConfigService } from "../oauth/oauth-client-config-service.ts";
import { OAuthCredentialRefreshService } from "../oauth/oauth-credential-refresh-service.ts";
import { OAuthFlowService } from "../oauth/oauth-flow-service.ts";
import { PrivateLinkService } from "../oauth/private-link-service.ts";
import { SaasCleanupService } from "../saas/saas-cleanup-service.ts";
import { SaasClient } from "../saas/saas-client.ts";
import { SaasExecutionService } from "../saas/saas-execution-service.ts";
import { SaasOAuthService } from "../saas/saas-oauth-service.ts";
import { SaasProjectService } from "../saas/saas-project-service.ts";
import { TriggerMaintenance } from "../triggers/maintenance.ts";
import { TriggerRunner } from "../triggers/trigger-runner.ts";
import { ActionRunner } from "./actions/action-runner.ts";
import { normalizeOAuthResultOrigins } from "./api/oauth-completion-page.ts";
import { ClientAppService } from "./client-apps/client-app-service.ts";
import { ConnectServer } from "./connect-server.ts";
import { RuntimeTokenService } from "./storage/runtime-token-service.ts";

export interface ConnectAppOptions {
  network?: ProviderNetworkPolicy;
  catalog: CatalogStore;
  providerLoader: IProviderLoader;
  providerHttpDispatch?: ProviderHttpDispatchOptions;
  runtimeDatabase: RuntimeDatabase;
  transitFiles: ITransitFileService;
  uploadTransitFile?: (request: Request) => Promise<TransitFileUpload>;
  publicOrigin: string;
  configuredOrigin?: string;
  secretCodec: ISecretCodec;
  /** The key behind `secretCodec`. Private links are signed with a key derived from it. */
  encryptionKey?: string;
  /** The Slack app a private link's person signs in with. Without both values private links are off. */
  slackClientId?: string;
  slackClientSecret?: string;
  adminToken?: string;
  runtimeToken?: string;
  eventVerifyToken?: string;
  requireRuntimeAuth?: boolean;
  allowedCustomOAuth?: string[];
  verifyRuntimeJwt?: RuntimeJwtVerifier;
  actionPolicy?: ActionPolicyService;
  registerStaticRoutes?: (app: Hono) => void;
  /** Serve routes classed `disabled` and the console fallback. No server entry point sets it. */
  mountDisabledRoutes?: boolean;
  logger?: RuntimeLogger;
  computeRuntimeAuthConfigured?: boolean;
  compressApiResponses?: boolean;
  serveDocumentation?: boolean;
  oauthCloseDelaySeconds?: number;
  oauthResultOrigins?: string[];
}

export interface ConnectApp {
  saasCleanup: SaasCleanupService;
  triggerMaintenance: TriggerMaintenance;
  app: Hono;
  runtimeAuthConfigured: boolean;
}

export async function createConnectApp(options: ConnectAppOptions): Promise<ConnectApp> {
  const network = Object.freeze({
    allowPrivateNetwork: options.network?.allowPrivateNetwork ?? false,
    trustedHosts: Object.freeze([...(options.network?.trustedHosts ?? [])]),
  });
  const saasClient = new SaasClient();
  const saasProject = new SaasProjectService({
    catalog: options.catalog,
    store: options.runtimeDatabase.saasProjectStore,
    secretCodec: options.secretCodec,
    configuredOrigin: options.configuredOrigin,
    client: saasClient,
  });
  const saasOAuth = new SaasOAuthService({
    projects: saasProject,
    requests: options.runtimeDatabase.connectionRequestStore,
    client: saasClient,
  });
  const saas = new SaasExecutionService({ projects: saasProject, client: saasClient });
  const marketplace = new MarketplaceService({
    catalog: options.catalog,
    store: options.runtimeDatabase.marketplaceStore,
    secretCodec: options.secretCodec,
  });
  // A backend without the disabled groups' stores gets none of their services on a served path.
  const disabledGroups = !options.runtimeDatabase.withoutDisabledGroups;
  const servedMarketplace = disabledGroups ? marketplace : undefined;
  if (disabledGroups) {
    await withRuntimeExecution(
      { network, providerHttpDispatch: options.providerHttpDispatch },
      { operation: "runtime" },
      () => marketplace.initialize(),
    );
  }
  const runtimeTokens = new RuntimeTokenService(options.runtimeDatabase.runtimeTokenStore, options.logger);
  // A registered app counts too: once there is one, the runtime API stops answering anonymous callers.
  const hasStoredRuntimeTokens = async (): Promise<boolean> =>
    (await runtimeTokens.listTokens()).length > 0 ||
    (await options.runtimeDatabase.clientAppStore.listApps()).length > 0;
  const allowedCustomOAuth = new Set(options.allowedCustomOAuth);
  const isCustomClientConfigAllowed = (service: string): boolean =>
    allowedCustomOAuth.has("*") || allowedCustomOAuth.has(service);
  const oauthClientConfigs = new OAuthClientConfigService({
    catalog: options.catalog,
    origin: options.publicOrigin,
    store: options.runtimeDatabase.oauthClientConfigStore,
    isCustomClientConfigAvailable: (service) => options.secretCodec.encrypted && isCustomClientConfigAllowed(service),
  });
  const connections = new ConnectionService({
    providerHttpDispatch: options.providerHttpDispatch,
    catalog: options.catalog,
    oauthCredentials: new OAuthCredentialRefreshService(oauthClientConfigs, options.providerLoader),
    providerLoader: options.providerLoader,
    store: options.runtimeDatabase.connectionStore,
    logger: options.logger,
    marketplace: servedMarketplace,
  });
  const actions = new ActionRunner({
    network,
    providerHttpDispatch: options.providerHttpDispatch,
    catalog: options.catalog,
    providerLoader: options.providerLoader,
    connections,
    runs: options.runtimeDatabase.runLogStore,
    saas: disabledGroups ? saas : undefined,
    transitFiles: options.transitFiles,
    logger: options.logger,
    marketplace: servedMarketplace,
  });

  const clientApps = new ClientAppService({
    store: options.runtimeDatabase.clientAppStore,
    connections,
    catalog: options.catalog,
    adminTokenConfigured: Boolean(options.adminToken?.trim()),
    logger: options.logger,
  });
  const triggers = new TriggerRunner({
    network,
    oauthClientConfigs,
    providerHttpDispatch: options.providerHttpDispatch,
    catalog: options.catalog,
    providerLoader: options.providerLoader,
    connections,
    store: options.runtimeDatabase.triggerStore,
  });
  const triggerMaintenance = new TriggerMaintenance({
    network,
    providerHttpDispatch: options.providerHttpDispatch,
    store: options.runtimeDatabase.triggerStore,
    runner: triggers,
    tokens: options.runtimeDatabase.runtimeTokenStore,
    runtimePolicy: options.runtimeDatabase.runtimePolicyStore,
    deploymentPolicy: options.actionPolicy ?? new ExecutionPolicyService(),
    logger: options.logger,
  });
  const oauthFlow = new OAuthFlowService({
    clientConfigs: oauthClientConfigs,
    connections,
    providerLoader: options.providerLoader,
    states: options.runtimeDatabase.oauthStateStore,
    requests: options.runtimeDatabase.connectionRequestStore,
    secretCodec: options.secretCodec,
    isCustomClientConfigAllowed,
    saasOAuth: disabledGroups ? saasOAuth : undefined,
    approveLinked: (owner, connectionId, authorizationId, approval) =>
      clientApps.approveLinked(owner, connectionId, authorizationId, approval),
  });
  const privateLinks = new PrivateLinkService({
    catalog: options.catalog,
    oauthFlow,
    clientApps,
    people: options.runtimeDatabase.slackPersonStore,
    spentLinks: options.runtimeDatabase.spentLinkStore,
    slackSignIns: options.runtimeDatabase.slackSignInStore,
    slackClientId: options.slackClientId,
    slackClientSecret: options.slackClientSecret,
    secretCodec: options.secretCodec,
    encryptionKey: options.encryptionKey,
    configuredOrigin: options.configuredOrigin,
    logger: options.logger,
  });
  return {
    triggerMaintenance,
    saasCleanup: new SaasCleanupService({
      network,
      providerHttpDispatch: options.providerHttpDispatch,
      store: options.runtimeDatabase.saasProjectStore,
      requests: options.runtimeDatabase.connectionRequestStore,
      client: saasClient,
      logger: options.logger,
    }),
    app: new ConnectServer({
      network,
      providerHttpDispatch: options.providerHttpDispatch,
      catalog: options.catalog,
      publicOrigin: options.publicOrigin,
      providerLoader: options.providerLoader,
      connections,
      oauthClientConfigs,
      oauthFlow,
      privateLinks,
      clientApps,
      actions,
      triggers,
      triggerMaintenance,
      idempotency: options.runtimeDatabase.idempotencyStore,
      transitFiles: options.transitFiles,
      uploadTransitFile: options.uploadTransitFile,
      runtimeTokens,
      runtimePolicyStore: options.runtimeDatabase.runtimePolicyStore,
      registerStaticRoutes: options.registerStaticRoutes,
      mountDisabledRoutes: options.mountDisabledRoutes,
      eventVerifyToken: options.eventVerifyToken,
      auth: {
        adminToken: options.adminToken,
        runtimeToken: options.runtimeToken,
        requireRuntimeAuth: options.requireRuntimeAuth,
        hasRuntimeTokens: hasStoredRuntimeTokens,
        resolveRuntimeToken: (token) => runtimeTokens.resolveToken(token),
        resolveAppKey: (key) => clientApps.authenticate(key),
        verifyRuntimeJwt: options.verifyRuntimeJwt,
      },
      actionPolicy: options.actionPolicy,
      logger: options.logger,
      marketplace: servedMarketplace,
      saas: disabledGroups ? saas : undefined,
      saasProject: disabledGroups ? saasProject : undefined,
      saasOAuth: disabledGroups ? saasOAuth : undefined,
      compressApiResponses: options.compressApiResponses,
      serveDocumentation: options.serveDocumentation,
      oauthCloseDelaySeconds: options.oauthCloseDelaySeconds,
      // Validated here as well as where the environment is read, so a host
      // that passes the option directly gets the same refusal of `*`.
      oauthResultOrigins: normalizeOAuthResultOrigins(options.oauthResultOrigins ?? []),
    }).createApp(),
    runtimeAuthConfigured:
      Boolean(options.requireRuntimeAuth) ||
      Boolean(options.runtimeToken) ||
      Boolean(options.verifyRuntimeJwt) ||
      (options.computeRuntimeAuthConfigured === false ? false : await hasStoredRuntimeTokens()),
  };
}
