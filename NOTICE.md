# Notices

OOMOL Connect is licensed under the Apache License, Version 2.0, except where otherwise noted.

Third-party provider and app names, trademarks, logos, icons, service marks, trade names, APIs,
documentation, and brand assets remain the property of their respective owners.

References to third-party providers are included for identification and interoperability only. Such
references do not imply endorsement, sponsorship, partnership, certification, or verification by the
third-party owner.

## Modified files

This project is a fork of oomol-lab/open-connector v1.9.4. These upstream files have been modified:

- `README.md`
- `SECURITY.md`
- `deploy/helm/open-connector/README.md`
- `deploy/helm/open-connector/templates/NOTES.txt`
- `deploy/helm/open-connector/templates/configmap.yaml`
- `deploy/helm/open-connector/templates/deployment.yaml`
- `deploy/helm/open-connector/values.schema.json`
- `deploy/helm/open-connector/values.yaml`
- `docker-compose.yml`
- `docs/cloudflare.md`
- `docs/configuration.md`
- `docs/credentials.md`
- `docs/docker-ghcr.md`
- `docs/fly-io.md`
- `docs/gmail-oauth-sdk.md`
- `docs/instagram-oauth.md`
- `docs/marketplace.md`
- `docs/programmatic-connections.md`
- `docs/quickstart.md`
- `docs/runtime-api.md`
- `docs/saas-maintenance.md`
- `docs/saas-oauth.md`
- `docs/single-binary.md`
- `examples/local-http/README.md`
- `examples/mcp-client/README.md`
- `examples/openai-tools/README.md`
- `fly.toml`
- `package.json`
- `scripts/dev-local.ts`
- `scripts/smoke-binary.ts`
- `src/server/api/auth.ts`
- `src/server/api/saas-oauth-routes.test.ts`
- `src/server/api/saas-project-routes.test.ts`
- `src/server/cloudflare.test.ts`
- `src/server/cloudflare.ts`
- `src/server/cloudflare/mcp-oauth.ts`
- `src/server/connect-app.ts`
- `src/server/connect-server.test.ts`
- `src/server/connect-server.ts`
- `src/server/connector-runtime.ts`
- `src/server/index.ts`
- `src/server/storage/sqlite/runtime-store.test.ts`
- `src/server/trigger-runtime.test.ts`
- `wrangler.example.jsonc`
- `docs/client-onboarding.md`
- `docs/deployment-options/README.md`
- `docs/sdk-cli.md`
- `renovate.json`
- `docs/headless.md`
- `examples/local-http/client.ts`
- `scripts/benchmark-sqlite-token-statements.ts`
- `scripts/fixtures/headless-host.mjs`
- `scripts/runtime-data.test.ts`
- `scripts/test-mcp-oauth.py`
- `src/connection-service.test.ts`
- `src/connection-service.ts`
- `src/connection-store.ts`
- `src/credential-resolver.ts`
- `src/execution-target.test.ts`
- `src/execution-target.ts`
- `src/mcp.test.ts`
- `src/mcp.ts`
- `src/oauth/oauth-flow-service.test.ts`
- `src/oauth/oauth-flow-service.ts`
- `src/oauth/oauth-retirement.test.ts`
- `src/providers/baizhi_mcp/executors.test.ts`
- `src/providers/drawio_mcp/executors.test.ts`
- `src/providers/moneyforward_mcp/executors.test.ts`
- `src/saas/saas-cleanup-service.test.ts`
- `src/saas/saas-execution-service.test.ts`
- `src/saas/saas-oauth-service.ts`
- `src/server/actions/action-runner.test.ts`
- `src/server/actions/action-runner.ts`
- `src/server/api/auth.test.ts`
- `src/server/api/connection-routes.test.ts`
- `src/server/api/connection-routes.ts`
- `src/server/api/console-catalog-routes.ts`
- `src/server/api/console-oauth-routes.ts`
- `src/server/api/event-verification-routes.ts`
- `src/server/api/mcp-routes.ts`
- `src/server/api/openapi.test.ts`
- `src/server/api/openapi.ts`
- `src/server/api/policy-routes.ts`
- `src/server/api/route-classes.ts`
- `src/server/api/run-log-routes.ts`
- `src/server/api/runtime-app-routes.ts`
- `src/server/api/runtime-catalog-routes.ts`
- `src/server/api/runtime-execution-routes.ts`
- `src/server/api/saas-completion-page.test.ts`
- `src/server/api/saas-completion-page.ts`
- `src/server/api/saas-oauth-routes.ts`
- `src/server/api/trigger-routes.ts`
- `src/server/cloudflare/mcp-consent-page.ts`
- `src/server/connector-runtime.test.ts`
- `src/server/proxy/proxy-runner.test.ts`
- `src/server/proxy/proxy-runner.ts`
- `src/server/storage/connection-request-store.cases.ts`
- `src/server/storage/connection-request-store.ts`
- `src/server/storage/connection-retirement.ts`
- `src/server/storage/connection-store.ts`
- `src/server/storage/d1/runtime-store.test.ts`
- `src/server/storage/d1/runtime-store.ts`
- `src/server/storage/idempotency-store.ts`
- `src/server/storage/oauth-state-store.ts`
- `src/server/storage/postgres/integration.test.ts`
- `src/server/storage/postgres/runtime-store.test.ts`
- `src/server/storage/postgres/runtime-store.ts`
- `src/server/storage/runtime-sql.ts`
- `src/server/storage/runtime-store.ts`
- `src/server/storage/runtime-token-service.test.ts`
- `src/server/storage/runtime-token-service.ts`
- `src/server/storage/saas-project-store.cases.ts`
- `src/server/storage/saas-project-store.ts`
- `src/server/storage/sqlite/runtime-store.ts`
- `src/server/storage/trigger-store.cases.ts`
- `src/server/storage/trigger-store.ts`
- `src/triggers/maintenance.ts`
- `src/triggers/resources.ts`
- `src/triggers/store.ts`
- `src/triggers/subscriptions.ts`
- `src/triggers/trigger-runner.ts`
- `vitest.config.ts`
