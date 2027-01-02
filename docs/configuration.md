# Configuration

Managed provider actions can be configured through the [Connector Marketplace](marketplace.md). Marketplace is disabled in this fork.

## Startup requirements and disabled features

- The Node server, `npm run dev` and the Cloudflare Worker require `OOMOL_CONNECT_ADMIN_TOKEN` and
  `OOMOL_CONNECT_ENCRYPTION_KEY`. An empty or whitespace-only value counts as missing. Node exits before
  opening a listener; the Worker answers every request with 503. The `migrate` command needs neither.
- `/v1` and `/mcp` always need a runtime token (`OOMOL_CONNECT_RUNTIME_TOKEN` or one created through
  `POST /api/runtime-tokens`), a verified JWT, or MCP OAuth. `POST /v1/actions/:actionId` also accepts
  the admin token. A JWT, the static runtime token and the MCP OAuth legacy token have no
  [connection owner](runtime-api.md#connection-owners): use a stored token to run actions or reach connections.
- Downloading a transit file (`GET /api/files/:fileId`) needs a runtime or admin credential, so a
  `downloadUrl` cannot be fetched anonymously: not by a third party, and not by an action that takes a plain
  URL. Actions with a transit-file input take the `fileId` and are not affected.
- Marketplace, SaaS OAuth, triggers, provider event verification and the web console are disabled. Their
  routes answer 404, also to the admin, and no setting turns them back on. The rest of this document and
  the linked upstream documents may still describe them.
- `src/server/api/route-classes.ts` lists who may reach each route.

OpenConnector is configured with environment variables.

Embedding hosts can also configure opt-in [provider HTTP dispatch hooks](provider-http-dispatch.md)
through runtime options to admit, delay or deny each upstream HTTP attempt.

| Variable                                    | Default                   | Purpose                                                                                                                                                              |
| ------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                      | `3000`                    | Local HTTP server port.                                                                                                                                              |
| `HOST`                                      | `127.0.0.1`               | Bind address. Docker image sets `0.0.0.0`.                                                                                                                           |
| `OOMOL_CONNECT_ORIGIN`                      | `http://localhost:<PORT>` | Public origin used for OAuth redirect URLs and Action guide request examples. A path in it is a mount prefix that every request must carry.                          |
| `OOMOL_CONNECT_DATA_DIR`                    | `./data`                  | SQLite database, local transit files, and Node upload staging. Docker uses `/app/data`.                                                                              |
| `OOMOL_CONNECT_DATABASE_URL`                | unset                     | PostgreSQL or MongoDB connection URL. When unset, the Node runtime uses SQLite under the data directory.                                                             |
| `OOMOL_CONNECT_DATABASE_POOL_MAX`           | `10`                      | Maximum database connections per Node runtime instance.                                                                                                              |
| `OOMOL_CONNECT_DATABASE_CONNECT_TIMEOUT_MS` | `10000`                   | Database connection timeout in milliseconds (MongoDB: server selection).                                                                                             |
| `OOMOL_CONNECT_ENCRYPTION_KEY`              | required                  | Master key: wraps each owner's key and encrypts secrets that belong to no person. See [credentials](credentials.md#a-key-for-each-owner).                            |
| `OOMOL_CONNECT_SLACK_CLIENT_ID`             | unset                     | Client id of the Slack app that people sign in with to use a [private account link](credentials.md#private-account-links).                                           |
| `OOMOL_CONNECT_SLACK_CLIENT_SECRET`         | unset                     | Client secret of that app. Without both Slack values private links are refused.                                                                                      |
| `OOMOL_CONNECT_NEW_ENCRYPTION_KEY`          | unset                     | New key used by `runtime:data rotate-key`.                                                                                                                           |
| `OOMOL_CONNECT_ADMIN_TOKEN`                 | required                  | Bearer token for the admin API and docs.                                                                                                                             |
| `OOMOL_CONNECT_RUNTIME_TOKEN`               | unset                     | Optional bootstrap runtime bearer token for `/v1` and MCP callers.                                                                                                   |
| `OOMOL_CONNECT_EVENT_VERIFY_TOKEN`          | unset                     | Dedicated bearer token for the `slackbot` and `microsoft_teams_bot` `/events/verify` routes. When unset they return 404. Separate from the admin and runtime tokens. |
| `OOMOL_CONNECT_ALLOWED_CUSTOM_OAUTH`        | unset                     | Enables connection-scoped OAuth apps for `*` or a comma-separated service list.                                                                                      |
| `OOMOL_CONNECT_JWKS_URI`                    | unset                     | Node-only JWKS endpoint for validating runtime JWT access tokens.                                                                                                    |
| `OOMOL_CONNECT_JWT_ISSUER`                  | unset                     | Expected `iss` claim for runtime JWT access tokens.                                                                                                                  |
| `OOMOL_CONNECT_JWT_AUDIENCE`                | unset                     | Expected API `aud` claim for runtime JWT access tokens.                                                                                                              |
| `OOMOL_CONNECT_ALLOWED_ACTIONS`             | unset                     | Comma-separated executable action allowlist. Supports `service.*` and `*`.                                                                                           |
| `OOMOL_CONNECT_BLOCKED_ACTIONS`             | unset                     | Comma-separated executable action denylist. Supports `service.*` and `*`.                                                                                            |
| `OOMOL_CONNECT_ALLOWED_PROXIES`             | unset                     | Comma-separated provider proxy allowlist. Supports service names and `*`.                                                                                            |
| `OOMOL_CONNECT_BLOCKED_PROXIES`             | unset                     | Comma-separated provider proxy denylist. Supports service names and `*`.                                                                                             |
| `OOMOL_CONNECT_ALLOWED_TRIGGERS`            | unset                     | Comma-separated Trigger allowlist; exact IDs, `<service>.*`, or `*`.                                                                                                 |
| `OOMOL_CONNECT_BLOCKED_TRIGGERS`            | unset                     | Comma-separated Trigger block rules; block rules override grants.                                                                                                    |
| `OOMOL_CONNECT_ALLOW_PRIVATE_NETWORK`       | `false`                   | Allow self-hosted provider connections to target private networks. See below.                                                                                        |
| `OOMOL_CONNECT_EGRESS_TRUSTED_HOSTS`        | unset                     | Trusted hosts routed through a corporate VPN. See below.                                                                                                             |
| `OOMOL_CONNECT_LOG_LEVEL`                   | `info`                    | Pino log level for the local Node server.                                                                                                                            |
| `OOMOL_CONNECT_TRANSIT_FILE_BACKEND`        | `local`                   | Node transit-file backend: `local` or `s3`.                                                                                                                          |
| `OOMOL_CONNECT_TRANSIT_FILE_TTL_SECONDS`    | `86400`                   | Transit file lifetime before cleanup.                                                                                                                                |
| `OOMOL_CONNECT_TRANSIT_FILE_MAX_BYTES`      | `104857600`               | Maximum transit file upload size.                                                                                                                                    |
| `OOMOL_CONNECT_S3_BUCKET`                   | unset                     | Bucket used when the Node transit-file backend is `s3`.                                                                                                              |
| `OOMOL_CONNECT_S3_REGION`                   | `us-east-1`               | S3 signing region. Use the value required by the storage service.                                                                                                    |
| `OOMOL_CONNECT_S3_ENDPOINT`                 | AWS S3                    | S3-compatible endpoint for MinIO, Cloudflare R2, Alibaba Cloud OSS, or another object store.                                                                         |
| `OOMOL_CONNECT_S3_FORCE_PATH_STYLE`         | `false`                   | Use path-style S3 URLs. This is commonly required by local MinIO deployments.                                                                                        |
| `OOMOL_CONNECT_S3_ACCESS_KEY_ID`            | SDK credential chain      | Explicit S3 access key ID. Configure it with the secret key, or omit both.                                                                                           |
| `OOMOL_CONNECT_S3_SECRET_ACCESS_KEY`        | SDK credential chain      | Explicit S3 secret access key. Configure it with the access key ID, or omit both.                                                                                    |
| `OOMOL_CONNECT_S3_SESSION_TOKEN`            | unset                     | Optional session token used with explicit S3 credentials.                                                                                                            |
| `OOMOL_CONNECT_RUN_LIMIT`                   | `5000`                    | Recent action run audit records retained for each owner.                                                                                                             |
| `OOMOL_CONNECT_CATALOG_LAZY_SCHEMAS`        | `true`                    | Read action JSON schemas from the catalog files on demand instead of keeping them in memory. See below.                                                              |
| `OOMOL_CONNECT_CATALOG_SCHEMA_CACHE_FILES`  | `64`                      | Provider files whose action schemas stay cached when lazy schemas are on.                                                                                            |
| `OOMOL_CONNECT_OAUTH_CLOSE_DELAY_SECONDS`   | `5`                       | Seconds the OAuth completion page waits before closing its window. `0` closes it as soon as it loads.                                                                |
| `OOMOL_CONNECT_OAUTH_RESULT_ORIGINS`        | unset                     | Comma-separated exact origins a provider-refusal callback page may `postMessage` its result to (its opener). `*` is refused.                                         |

Example:

```bash
OOMOL_CONNECT_DATA_DIR="$PWD/data" \
OOMOL_CONNECT_ENCRYPTION_KEY="replace-with-a-long-random-secret" \
OOMOL_CONNECT_ADMIN_TOKEN="replace-with-an-admin-token" \
OOMOL_CONNECT_ALLOWED_ACTIONS="hackernews.*,github.get_current_user" \
OOMOL_CONNECT_ALLOWED_PROXIES="github" \
npm run dev
```

Create persistent runtime tokens with `POST /api/runtime-tokens`.
Only token hashes are stored: the Node server stores persistent-token records in its selected SQLite
or PostgreSQL database, while
Cloudflare Workers store them in D1. Persistent tokens have independent Action rules, provider
proxy grants, and optional connection grants. A new token has no proxy access until its
`allowedProxies` includes a provider service or `*`; those grants can only narrow the deployment
and runtime proxy policy. `allowedConnections` is omitted or `[]` to grant every connection of the
token's [owner](runtime-api.md#connection-owners) and is not a deployment setting: there is no `OOMOL_CONNECT_ALLOWED_CONNECTIONS` variable.
A non-empty list grants exact stable, opaque IDs returned by the connection APIs. Include the
default connection's ID if unnamed HTTP, MCP, or proxy requests should succeed. Virtual `no_auth`
connections do not require a grant. Create requests may omit the field; updates must send
`allowedConnections` so a PUT cannot drop an existing restriction.
`OOMOL_CONNECT_RUNTIME_TOKEN` remains available for bootstrap scripts and backward compatibility.
The bootstrap token has no [connection owner](runtime-api.md#connection-owners), so it lists providers and actions only:
action search, connections, actions, the proxy and MCP tools answer `403 connection_owner_required`.

## Runtime database

The Node runtime uses `OOMOL_CONNECT_DATA_DIR/connect.sqlite` by default and applies SQLite
migrations automatically when it opens the database. Leave `OOMOL_CONNECT_DATABASE_URL` unset to
keep this zero-configuration mode.

Set a `postgres:` or `postgresql:` connection URL to use PostgreSQL 15 or newer instead:

```bash
OOMOL_CONNECT_DATABASE_URL="postgresql://open_connector:password@db.example.com:5432/open_connector?sslmode=verify-full" \
npm run runtime:migrate

OOMOL_CONNECT_DATABASE_URL="postgresql://open_connector:password@db.example.com:5432/open_connector?sslmode=verify-full" \
npm start
```

PostgreSQL migrations are explicit: run `npm run runtime:migrate` before the first server start and
before starting a new application version that includes pending migrations. The server performs a
read-only schema check and refuses to start with an actionable error when required migrations are
missing. It never applies PostgreSQL DDL during startup.

The migration command and application may use different database roles. The migration role needs
permission to create and alter runtime tables and indexes. The application role needs CRUD access to
the runtime tables plus `SELECT` access to `runtime_migrations`; it does not need DDL permission.
Treat both connection URLs as secrets and use a TLS-verifying connection configuration for remote
databases.

### MongoDB

Set a `mongodb:` or `mongodb+srv:` connection URL to use MongoDB instead. It is tested with MongoDB 8.0.

```bash
OOMOL_CONNECT_DATABASE_URL="mongodb://crew_connect:password@db.example.com:27017/crew_connect?replicaSet=rs0&authSource=admin&tls=true" \
npm start
```

- The URL must name the database in its path. Startup fails without one, rather than writing to the
  driver's default database.
- The server must be a replica set, because credential writes use
  transactions. One node is enough: start `mongod` with `--replSet` and run `rs.initiate()`. Startup
  fails with a message saying so against a standalone server.
- The server creates its collections and indexes when it starts, so there is no migration step.
  Starting it again, or starting several instances together, is safe. The database role needs
  `readWrite` on that database.
- Reads go to the primary and writes wait for a majority, whatever the URL says.
- Stored secrets use `OOMOL_CONNECT_ENCRYPTION_KEY` exactly as with the other backends. Key rotation is
  one transaction, so everything moves to the new key or nothing does. MongoDB limits how long a
  transaction may run (60 seconds by default), which bounds the data one rotation can rewrite.
- Triggers, the SaaS integration and Marketplace are disabled route groups and have no MongoDB
  storage. Any call into their storage fails with `MongoUnsupportedStorageError`, including
  `runtime:data -- reset-instance`.

### Choosing a backend

Each process selects exactly one backend. Backends are not synchronized, and selecting PostgreSQL or
MongoDB does not import an existing `connect.sqlite` database. Removing the URL makes the runtime use
the existing SQLite database again.

For multiple Node instances, configure the same PostgreSQL database and
`OOMOL_CONNECT_ENCRYPTION_KEY` on every instance. Also use the S3-compatible transit-file backend so
files are shared across instances. Size `OOMOL_CONNECT_DATABASE_POOL_MAX` so the total across all
instances leaves capacity for migrations and database administration.

## JWT access tokens

The Node server can validate JWT access tokens issued by an existing identity provider for `/v1/*`
and `/mcp`. Configure all three settings together:

```bash
OOMOL_CONNECT_JWKS_URI="https://idp.example.com/oauth2/jwks" \
OOMOL_CONNECT_JWT_ISSUER="https://idp.example.com" \
OOMOL_CONNECT_JWT_AUDIENCE="https://connect-api.example.com" \
npm run dev
```

`OOMOL_CONNECT_JWKS_URI` must be the direct HTTPS JWKS endpoint, not an OIDC discovery URL. Plain
HTTP is accepted only for loopback endpoints used during local development. `OOMOL_CONNECT_JWT_AUDIENCE`
should identify this API resource, not a web application's OIDC client. OpenConnector requires an
expiration claim and validates the JWT signature, issuer, audience, expiration, and not-before time.
Clients send the access token as `Authorization: Bearer <jwt>`.

JWT authentication is additive: the bootstrap runtime token and persistent `oct_...` tokens remain
valid when JWT verification is configured. For a JWT-only deployment, leave
`OOMOL_CONNECT_RUNTIME_TOKEN` unset and revoke any persistent runtime tokens. JWTs have no
[connection owner](runtime-api.md#connection-owners), so a JWT-only deployment only lists providers and actions. JWTs do not grant
access to the admin API or docs, which need `OOMOL_CONNECT_ADMIN_TOKEN`.

OpenConnector acts only as a resource server. It does not implement OIDC discovery or login, accept
ID tokens as API credentials, or map JWT claims to action and proxy policy. JWT verification is
currently available only on the Node server, not Cloudflare Workers.

## S3-compatible transit files

The Node runtime stores transit files under `data/files` by default. Set
`OOMOL_CONNECT_TRANSIT_FILE_BACKEND=s3` to share transit files across multiple Node or Docker
instances through AWS S3 or an S3-compatible service such as MinIO, Cloudflare R2, or Alibaba Cloud
OSS:

```bash
OOMOL_CONNECT_TRANSIT_FILE_BACKEND=s3 \
OOMOL_CONNECT_S3_BUCKET=open-connector-transit-files \
OOMOL_CONNECT_S3_REGION=us-east-1 \
OOMOL_CONNECT_S3_ENDPOINT=http://minio:9000 \
OOMOL_CONNECT_S3_FORCE_PATH_STYLE=true \
npm start
```

`OOMOL_CONNECT_S3_BUCKET` is required for the S3 backend. The endpoint is optional for AWS S3 and
required for other S3-compatible services. Configure `OOMOL_CONNECT_S3_ACCESS_KEY_ID` and
`OOMOL_CONNECT_S3_SECRET_ACCESS_KEY` together through a secret manager or deployment secret
configuration, or omit both to use the AWS SDK credential chain. Instance, task, and pod roles
therefore continue to work on AWS without explicit credentials.

For Cloudflare R2, use the account S3 endpoint and set the region to `auto`. For Alibaba Cloud OSS,
use its S3-compatible endpoint (`https://s3.oss-<region>.aliyuncs.com`), set the matching region, and
leave path-style access disabled. MinIO commonly uses its server URL as the endpoint with
`OOMOL_CONNECT_S3_FORCE_PATH_STYLE=true`.

Uploads and downloads continue to use `/api/files`; the bucket does not need to be public. All
instances must use the same bucket and S3 settings. The runtime rejects expired files when they are
read, but it does not scan the bucket. Configure a bucket lifecycle rule that deletes objects under
the `transit/` prefix after the configured transit-file TTL so unread expired objects are also
removed.

Each S3 transit file uses one object. Its original file name is encoded in S3 user metadata, while
the content type, size, and modification time come from the object's native S3 fields. There is no
separate metadata sidecar object in the S3 backend.

On Node, multipart uploads to `/api/files` are streamed into
`OOMOL_CONNECT_DATA_DIR/tmp/transit-files` before they are moved into local storage or streamed to
S3 with a known content length. The staging file is removed after success or failure, so upload
memory stays bounded by stream buffers instead of file size. A hard process termination can leave a
partial staging file; startup removes managed staging files older than the configured transit-file
TTL. Ensure each instance has enough local disk for its concurrent in-progress uploads even when S3
is the final backend.

## Private network access

By default OpenConnector applies a public-only SSRF guard to every user-supplied
URL, including self-hosted provider instance URLs (for example the Dokploy
**Instance URL**). Connections may therefore only target public addresses, and
private targets are rejected during connection setup.

Some self-hosted services are only reachable over a LAN or an overlay network
such as Tailscale or NetBird. To allow those connections, set
`OOMOL_CONNECT_ALLOW_PRIVATE_NETWORK=true`. When enabled, connections for the
self-hosted providers that opt in (**Dokploy**, **n8n**, **GitLab**,
**Gitea**, **Home Assistant**, **IMAP Mailbox**, and others) may target:

- RFC 1918 ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
- Carrier-grade NAT / shared address space `100.64.0.0/10` (Tailscale, NetBird)
- Private hostname suffixes: `.local`, `.internal`, `.home`, `.lan`
- Plain `http://` instance URLs, for providers that otherwise require HTTPS

The following targets stay blocked even when the flag is enabled:

- Loopback and localhost (`127.0.0.0/8`, `localhost`, `.localhost`)
- Link-local and cloud metadata (`169.254.0.0/16`, `100.100.100.200/32`, and
  metadata hostnames such as `metadata.google.internal`)
- Reserved, multicast, and broadcast ranges, and all IPv6 targets

> **Enable this only on a single-tenant, self-hosted runtime that you operate.**
> On a shared or multi-tenant deployment, turning it on lets any connection
> owner reach the operator's internal network from the runtime's egress
> position, so leave it at the `false` default there.

### Corporate VPN host exceptions

Some corporate VPNs map public SaaS domains into private or benchmark address
space such as `198.18.0.0/15`. If those requests are rejected by the egress
guard, list the trusted domains in `OOMOL_CONNECT_EGRESS_TRUSTED_HOSTS`:

```bash
OOMOL_CONNECT_EGRESS_TRUSTED_HOSTS=".feishu.cn,.larksuite.com" npm run dev
```

An entry starting with `.` matches the domain and its subdomains; any other
entry matches one exact hostname. The exception allows matching hosts to use
private and VPN-mapped addresses, but loopback, link-local, cloud-metadata,
multicast, and other unsafe special-use targets remain blocked.

> **Enable this only on a single-tenant or otherwise trusted runtime.** This is
> a deployment-wide egress exception, not per-connection authorization. Keep
> entries narrowly scoped to domains you trust.

## Lazy catalog schemas

The generated catalog ships one JSON file per provider. Action input and output schemas
make up most of that data. Both the standalone server and embedded runtime now load
schemas on demand by default, reducing startup work and resident memory.

To restore eager loading, which keeps the complete catalog in memory:

```bash
OOMOL_CONNECT_CATALOG_LAZY_SCHEMAS=false npm run dev
```

Embedded hosts use `lazySchemas: false` for the same behavior. This default changed
from eager loading for the standalone server; see the [release notes](../CHANGELOG.md).

Action metadata stays in memory: ids, names, descriptions, required scopes, provider permissions,
follow-up and async lifecycle links, and execution flags. Only the two schema fields are read back
from the provider file when something asks for them, and the schemas of the 64 most recently used
provider files stay cached. `OOMOL_CONNECT_CATALOG_SCHEMA_CACHE_FILES` tunes that number: each
cached file holds every schema of one provider, typically tens to a few hundred KB parsed, so 64
files is on the order of a few MB to a few tens of MB. Values that are not positive integers fall
back to the default. Set it higher when one server serves many providers repeatedly, and lower on
the tightest machines. Responses are byte-identical to eager loading, so this is a
memory-for-reads trade and not an API change.

`npm run generate:catalog` also writes `catalog/apps-index.json`, the catalog without its schemas.
With lazy schemas on, the server reads that one file at startup instead of every provider file (on
the single-file executable this is what keeps the embedded provider files from being paged in);
schemas still come from the provider files on access. An index that does not describe the provider
files next to it is refused at startup, and a missing index falls back to reading the provider files
with a warning; both are fixed by regenerating the catalog.

What changes operationally:

- The catalog directory must stay readable while the server runs. Replacing or deleting it under a
  running server makes later schema reads fail. The single-file executable reads the catalog from
  its own embedded filesystem, so it needs nothing extra.
- Keep `catalog/apps-index.json` next to `catalog/apps/` when copying a generated catalog.
- Reading or running one action reads one provider file. `GET /api/actions`, which serializes every
  action, and action search across many services re-read files as they go.
- This is a Node and single-binary setting. Cloudflare Workers load the catalog from asset chunks
  and ignore it.

## Cloudflare Workers

Cloudflare uses the same environment variable names for origin, static auth tokens, execution
policy, transit file limits, and data encryption. The JWT settings above, `PORT`, `HOST`,
`OOMOL_CONNECT_DATA_DIR`, `OOMOL_CONNECT_CATALOG_LAZY_SCHEMAS`, and
`OOMOL_CONNECT_CATALOG_SCHEMA_CACHE_FILES` are Node-only settings.

The Worker runtime also requires these bindings in `wrangler.local.jsonc`. Copy
`wrangler.example.jsonc` to `wrangler.local.jsonc` and fill in your own Cloudflare resource IDs
before running Wrangler commands.

- `DB`: D1 database for connections, OAuth config/state, runtime tokens, run logs, and idempotency
  claims and responses.
- `TRANSIT_FILES`: R2 bucket or Workers KV namespace for temporary transit files.
- `ASSETS`: Workers Static Assets binding that serves the catalog to the Worker.

R2 is the default transit-file backend. To use Workers KV, bind the KV namespace as
`TRANSIT_FILES` and set the Wrangler variable `TRANSIT_FILES_BACKEND` to `"kv"`. Configure exactly
one R2 bucket or KV namespace with that binding name. KV limits each file to 25 MiB, clamps the
transit-file TTL to a minimum of 60 seconds, and deletes expired files automatically.

Set secrets with Wrangler instead of committing them to config:

```bash
npx wrangler secret put OOMOL_CONNECT_ADMIN_TOKEN --config wrangler.local.jsonc
npx wrangler secret put OOMOL_CONNECT_ENCRYPTION_KEY --config wrangler.local.jsonc
```

Persistent runtime tokens need explicit `allowedTriggers` grants for Provider Triggers; old and new tokens default to no Trigger access. Trigger grants do not require `allowedProxies`. Stateful subscriptions require a persistent runtime token; environment tokens and verified JWTs support only permitted `options` and `read`. See [Provider Triggers](runtime-api.md#provider-triggers) for lifecycle, cleanup, account recovery and token rotation. Workers must have scheduled maintenance enabled and catalog assets available when Trigger cleanup is pending.

## Slack event verification

Configure the default Slack Bot OAuth application in the console with its Client ID and Client Secret. Its optional **Slack App ID** and **Slack Signing Secret** fields enable event verification; they are not required for OAuth authorization or ordinary actions. The Signing Secret belongs to the Slack application, not to each workspace installation.

Set `OOMOL_CONNECT_EVENT_VERIFY_TOKEN` to a dedicated secret and restart the runtime. An ingress service can then forward the exact Slack request body and signature headers:

```http
POST /v1/providers/slackbot/events/verify
Authorization: Bearer <event-verify-token>
X-Slack-Request-Timestamp: <original-timestamp>
X-Slack-Signature: <original-signature>
Content-Type: application/json

<original Slack request body, without re-serialization>
```

This endpoint uses only the deployment-default `slackbot` OAuth application configuration. Connection-specific OAuth app settings are not used, even if they contain a Signing Secret. No Connection or Open Flow deployment is required. Admin and runtime tokens do not grant access to this endpoint; the dedicated verification token grants no access to other APIs.

Successful responses use the runtime envelope:

```json
{
  "success": true,
  "message": "OK",
  "data": { "valid": true, "appId": "A0123456789", "challenge": null },
  "meta": {}
}
```

For `url_verification`, `challenge` contains the validated string. Your ingress must reply to Slack with the challenge; the verifier does not send that reply. An explicit `api_app_id` must match the configured app, including on challenges. Ordinary requests must have type `event_callback` and a matching `api_app_id`. The verifier checks the minimal envelope, not workspace authorization or business event fields.

The body limit is 64 KiB. Slack timestamps may differ from server time by at most 300 seconds in either direction. Repeated valid requests inside that window remain valid: your ingress owns deduplication, retries and scheduling. No event is stored or executed by verification.

| HTTP | errorCode                           | Meaning                                                  |
| ---- | ----------------------------------- | -------------------------------------------------------- |
| 400  | `invalid_event_payload`             | Invalid JSON, unsupported envelope, or invalid challenge |
| 401  | `unauthorized`                      | Missing or incorrect dedicated token                     |
| 401  | `invalid_webhook_signature`         | Invalid Slack signature                                  |
| 401  | `invalid_webhook_timestamp`         | Invalid timestamp or outside the allowed window          |
| 403  | `webhook_app_mismatch`              | App ID does not match the configured application         |
| 404  | `event_verification_disabled`       | No verification token configured                         |
| 409  | `event_verification_not_configured` | Default Slack App ID or Signing Secret missing           |
| 413  | `webhook_request_too_large`         | Body exceeds 64 KiB                                      |

Errors use the runtime failure envelope with `success: false`, `errorCode`, `message`, `data` and `meta`. Infrastructure failures remain server errors rather than invalid signatures.

When updating the default OAuth app through `PUT /api/oauth/configs/slackbot`, keep the same `clientId` and omit `clientSecret` or individual `secretExtra` keys to retain their stored values. Submit a new `secretExtra.signingSecret` to rotate it, or an empty string to clear it. Other configuration fields retain their existing replacement semantics. The console keeps blank secret inputs unchanged and provides an explicit clear-on-save checkbox for optional secrets. Changing `clientId` starts a new application configuration and does not inherit old secrets. Already-created Connections retain their own metadata; verification always reads the current default application configuration.

## Standalone and embedded configuration

The standalone server reads the environment variables on this page, owns its HTTP
listener, and closes the runtime on process shutdown. The [embedded runtime](headless.md)
accepts explicit options, leaves HTTP serving and shutdown to the host, and does not
read these environment variables. Both default to lazy action schemas; use
`OOMOL_CONNECT_CATALOG_LAZY_SCHEMAS=false` or `lazySchemas: false` for eager loading.
The embedded package includes its catalog and migrations; custom `assets` paths
must point to those generated assets. The host must await `runtime.close()`.

## Microsoft Teams bot event verification

Connect a Microsoft Teams Bot account with its Application (client) ID, then set `OOMOL_CONNECT_EVENT_VERIFY_TOKEN` as described for Slack. Teams delivers activities to the messaging endpoint of your own ingress, which can forward them for verification. `Authorization` carries the dedicated token, so forward the activity request's own `Authorization` header value in `X-Botframework-Authorization`:

```http
POST /v1/providers/microsoft_teams_bot/events/verify
Authorization: Bearer <event-verify-token>
X-Botframework-Authorization: <Authorization header of the Teams request>
X-OO-Connector-App-Id: <connection id>
Content-Type: application/json

<original Teams activity body, without re-serialization>
```

The bot is selected like it is for Actions: `X-OO-Connector-App-Id`, or an alias through `X-OO-Connector-Alias`. An unknown selector never falls back to another bot. The token audience must be that connection's Application (client) ID. Admin and runtime tokens do not grant access to this endpoint, and the dedicated token grants no access to other APIs.

The verifier follows the Bot Connector authentication rules: an RS256 signature from the keys Bot Framework publishes, issuer `https://api.botframework.com` or `https://api.botframework.us`, audience, expiry (with five minutes of clock tolerance), a `serviceurl` claim equal to the activity's `serviceUrl`, and the signing key's channel endorsement. The token does not sign the request body: the `serviceUrl` claim is what binds the two, so treat the activity's other fields as unauthenticated content that only your own ingress has checked.

Successful responses use the runtime envelope:

```json
{
  "success": true,
  "message": "OK",
  "data": {
    "valid": true,
    "appId": "00000000-0000-0000-0000-000000000001",
    "serviceUrl": "https://smba.trafficmanager.net/teams/",
    "channelId": "msteams"
  },
  "meta": {}
}
```

Use the returned `serviceUrl` for replies. The body limit is 64 KiB. No event is stored or executed by verification; your ingress owns deduplication, retries and scheduling.

| HTTP | errorCode                           | Meaning                                                     |
| ---- | ----------------------------------- | ----------------------------------------------------------- |
| 400  | `invalid_event_payload`             | Invalid JSON or missing `serviceUrl`                        |
| 401  | `unauthorized`                      | Missing or incorrect dedicated token                        |
| 401  | `invalid_webhook_signature`         | Invalid token, `serviceUrl` mismatch, or unendorsed channel |
| 401  | `invalid_webhook_timestamp`         | Token expired or not yet valid                              |
| 403  | `webhook_app_mismatch`              | Token audience is a different bot                           |
| 404  | `event_verification_disabled`       | No verification token configured                            |
| 404  | `connection_not_found`              | The selected connection does not exist                      |
| 409  | `event_verification_not_configured` | No Microsoft Teams Bot connection with an Application ID    |
| 413  | `webhook_request_too_large`         | Body exceeds 64 KiB                                         |
| 502  | `event_verification_unavailable`    | Bot Framework signing keys could not be fetched             |

Signing keys are cached for an hour and refetched when a token names an unknown key; a failed refresh keeps serving the keys already held. Government-cloud tokens (issuer `https://api.botframework.us`) are verified against that cloud's published keys.
