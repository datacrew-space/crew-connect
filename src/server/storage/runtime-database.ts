// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { IConnectionStore } from "../../connection-store.ts";
import type { IMarketplaceStore } from "../../marketplace/marketplace-service.ts";
import type { IOAuthClientConfigStore } from "../../oauth/oauth-client-config-service.ts";
import type { IOAuthStateStore } from "../../oauth/oauth-flow-service.ts";
import type { TriggerStore } from "../../triggers/store.ts";
import type { IClientAppStore } from "./client-app-store.ts";
import type { IConnectionRequestStore } from "./connection-request-store.ts";
import type { IIdempotencyStore } from "./idempotency-store.ts";
import type { IRuntimePolicyStore } from "./runtime-policy-store.ts";
import type { IRunLogStore } from "./runtime-store.ts";
import type { IRuntimeTokenStore } from "./runtime-token-service.ts";
import type { ISaasProjectStore } from "./saas-project-store.ts";
import type { ISlackPersonStore } from "./slack-person-store.ts";
import type { ISlackSignInStore } from "./slack-sign-in-store.ts";
import type { ISpentLinkStore } from "./spent-link-store.ts";

export interface RuntimeDatabase {
  saasProjectStore: ISaasProjectStore;
  connectionRequestStore: IConnectionRequestStore;
  connectionStore: IConnectionStore;
  triggerStore: TriggerStore;
  oauthClientConfigStore: IOAuthClientConfigStore;
  oauthStateStore: IOAuthStateStore;
  runtimeTokenStore: IRuntimeTokenStore;
  runtimePolicyStore: IRuntimePolicyStore;
  runLogStore: IRunLogStore;
  idempotencyStore: IIdempotencyStore;
  marketplaceStore: IMarketplaceStore;
  slackPersonStore: ISlackPersonStore;
  spentLinkStore: ISpentLinkStore;
  slackSignInStore: ISlackSignInStore;
  clientAppStore: IClientAppStore;
  /**
   * Set by a backend that does not implement the disabled route groups (triggers, SaaS and Marketplace). Their
   * stores then refuse every call, and nothing on a served route may reach them.
   */
  withoutDisabledGroups?: boolean;
}
