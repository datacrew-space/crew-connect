# Quickstart

Install dependencies, set the two required secrets, and start the server:

```bash
npm install
export OOMOL_CONNECT_ADMIN_TOKEN="$(openssl rand -hex 32)"
export OOMOL_CONNECT_ENCRYPTION_KEY="$(openssl rand -hex 32)"
npm run dev
```

The server refuses to start without the admin token and the encryption key. Keep the key: stored data
cannot be read without it.

Connections belong to [owners](runtime-api.md#connection-owners). In a second shell with the same admin token,
create a runtime token for one owner and export it:

```bash
curl -s -X POST http://localhost:3000/api/runtime-tokens \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'x-oo-connector-owner: local-admin' \
  -H 'content-type: application/json' \
  -d '{"name":"quickstart"}'

export OOMOL_CONNECT_RUNTIME_TOKEN="<token from the response>"
```

The `/v1` examples below need `-H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN"`,
and `/api` and `/docs` need the admin token. Export it only in the shell that sends requests. A server started with `OOMOL_CONNECT_RUNTIME_TOKEN` set treats
that value as its static runtime token, which has no owner, so the token's requests answer
`403 connection_owner_required`. Run `unset OOMOL_CONNECT_RUNTIME_TOKEN` before `npm run dev` in such a shell.
The later `npm run dev` examples assume the admin token and encryption key are still exported.

`npm install` and `npm run dev` create local generated files when they are missing or stale.

The API reference is at `http://localhost:3000/docs` (admin token required).

## Run A No-Auth Action

Hacker News does not need credentials, so it is the fastest way to verify the runtime:

```bash
curl -s -X POST http://localhost:3000/v1/actions/hackernews.get_top_stories \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

## Discover Actions

List services that expose actions:

```bash
curl -s http://localhost:3000/v1/actions \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN"
```

List action contracts for one service:

```bash
curl -s "http://localhost:3000/v1/actions?service=hackernews" \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN"
```

Get a local markdown guide for one action:

```bash
curl -s http://localhost:3000/api/actions/hackernews.get_top_stories/agent.md \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

Inspect local connections and the account identity exposed to users and agents:

```bash
curl -s http://localhost:3000/api/connections \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

## Configure An API Key Connection

Inspect the provider to see supported auth types and credential fields:

```bash
curl -s http://localhost:3000/api/providers/github \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

Store the default API key connection:

```bash
curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","values":{"apiKey":"github_pat_..."}}'
```

Store a named API key connection:

```bash
curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","connectionName":"work","values":{"apiKey":"github_pat_..."}}'
```

Execute an action with that default connection:

```bash
curl -s -X POST http://localhost:3000/v1/actions/github.get_current_user \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

## Configure An OAuth2 Connection

List OAuth configs and copy the `expectedRedirectUri` for your provider:

```bash
curl -s http://localhost:3000/api/oauth/configs \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

Paste that exact callback URL into your provider OAuth app. With the default port, GitHub uses:

```text
http://localhost:3000/oauth/callback
```

If you expose the runtime through another origin, set `OOMOL_CONNECT_ORIGIN` before starting it.

Store the provider OAuth client:

```bash
curl -s -X PUT http://localhost:3000/api/oauth/configs/github \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"clientId":"...","clientSecret":"..."}'
```

Start authorization and open the returned `authorizationUrl`:

```bash
curl -s -X POST http://localhost:3000/api/oauth/authorizations \
  -H 'x-oo-connector-owner: local-admin' \
  -H 'content-type: application/json' \
  -d '{"service":"github"}'
```

After the browser callback completes, the OAuth credential is stored as the default connection. Add
`"connectionName":"work"` to the authorization request to store the result as a named connection.

## Web Console

The web console is disabled in this fork. Use the admin API.

## Cloudflare Workers Preview

Create the Cloudflare resources, apply the D1 schema, and start a local Worker preview:

```bash
cp wrangler.example.jsonc wrangler.local.jsonc
npx wrangler d1 create open-connector
npx wrangler r2 bucket create open-connector-transit-files
npx wrangler d1 migrations apply open-connector --local --config wrangler.local.jsonc
npm run dev:cloudflare
```

For remote deploys, put the returned D1 `database_id` in ignored `wrangler.local.jsonc`, run the
migration with `--remote --config wrangler.local.jsonc`, set secrets with
`wrangler secret put --config wrangler.local.jsonc`, then run:

```bash
npm run deploy:cloudflare
```

The Worker runtime exposes catalog metadata, connection/token/OAuth state APIs, R2-backed transit
files, and the same generated provider action executor registry used by the Node runtime.

## Runtime Settings

Local runtime state is stored in `./data/connect.sqlite` by default. Override the directory with:

```bash
OOMOL_CONNECT_DATA_DIR=/path/to/data npm run dev
```

With Docker Compose, the bundled `connector-data` volume is mounted at `/app/data`.

To use PostgreSQL 15 or newer, explicitly apply migrations before the first start and before each
upgrade that adds migrations:

```bash
OOMOL_CONNECT_DATABASE_URL="postgresql://open_connector:password@localhost:5432/open_connector" \
npm run runtime:migrate

OOMOL_CONNECT_DATABASE_URL="postgresql://open_connector:password@localhost:5432/open_connector" \
npm run dev
```

The Node server checks that all required PostgreSQL migrations are present but never applies DDL at
startup. SQLite remains the default when `OOMOL_CONNECT_DATABASE_URL` is unset; the two backends are
not synchronized.

Set `OOMOL_CONNECT_ENCRYPTION_KEY` to encrypt stored credentials, OAuth client configuration, and
completed idempotent Action responses:

```bash
OOMOL_CONNECT_ENCRYPTION_KEY="replace-with-a-long-random-secret" \
OOMOL_CONNECT_ADMIN_TOKEN="replace-with-an-admin-token" \
npm run dev
```

Call the admin API and docs with the admin token:

```bash
curl -s http://localhost:3000/api/actions \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

Create persistent runtime tokens for `/v1` and `/mcp` with `POST /api/runtime-tokens`; only token hashes are
stored in the selected runtime database. Persistent tokens have no provider proxy access unless their independent
`allowedProxies` grant includes the provider service or `*`. A server-side `OOMOL_CONNECT_RUNTIME_TOKEN` is still
accepted, but it has no owner: it lists providers and actions only.

The server binds to `127.0.0.1` by default. Set `HOST=0.0.0.0` only when the runtime must be
reachable from outside the local machine or container.

Constrain executable actions with comma-separated action ids or provider wildcards:

```bash
OOMOL_CONNECT_ALLOWED_ACTIONS="hackernews.*,github.get_current_user" npm run dev
```

Provider proxies are controlled separately and are not affected by Action policy. Deployment and
runtime rules use `OOMOL_CONNECT_ALLOWED_PROXIES` and `OOMOL_CONNECT_BLOCKED_PROXIES`; persistent
runtime tokens must additionally grant each provider through `allowedProxies`.
