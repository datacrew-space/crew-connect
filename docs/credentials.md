# Credentials And Runtime Storage

The Node runtime stores connections, OAuth client configuration, pending OAuth states, runtime
tokens, recent run logs, and HTTP Action idempotency claims and responses in SQLite, PostgreSQL or MongoDB.
The Cloudflare Workers runtime stores the same runtime records in D1 and temporary transit files in
R2.

By default the database lives at:

```text
./data/connect.sqlite
```

Set `OOMOL_CONNECT_DATA_DIR` to use another directory. The Docker image defaults this to
`/app/data`, which is intended to be mounted as a volume. Set `OOMOL_CONNECT_DATABASE_URL` to use a
PostgreSQL or MongoDB database instead; see [configuration](configuration.md#runtime-database).

- `no_auth` providers are available as virtual connections and do not store secrets.
- `api_key` and `custom_credential` providers store their local secrets in the selected runtime database.
- `oauth2` providers use user-provided OAuth client configuration and a runtime callback URL.

For the Google OAuth client an install creates, see [google-oauth.md](google-oauth.md).

## SaaS OAuth credentials

A SaaS OAuth connection stores a remote account reference instead of a local OAuth credential.
Provider tokens and app secrets remain on SaaS; Connect encrypts the project API key and sensitive
authorization request data. Encryption and an explicit public origin are required before configuring
a project. See [SaaS OAuth](saas-oauth.md) for configuration, execution boundaries and outage handling,
and [maintenance](saas-maintenance.md) for backup restoration versus independent clone reset.

The commands on this page assume `OOMOL_CONNECT_ADMIN_TOKEN`, `OOMOL_CONNECT_ENCRYPTION_KEY` and
`OOMOL_CONNECT_RUNTIME_TOKEN` (a stored token created for owner `local-admin`) are exported, as in the
[quickstart](quickstart.md). `OOMOL_CONNECT_RUNTIME_TOKEN` belongs in the client shell only: unset it before
`npm run dev`, or the server treats it as its ownerless static token. Each connection belongs to one [owner](runtime-api.md#connection-owners). The web console is disabled.

## Encryption

Set `OOMOL_CONNECT_ENCRYPTION_KEY` to encrypt stored credentials, OAuth client configuration,
pending OAuth state, and completed idempotent Action response payloads:

```bash
OOMOL_CONNECT_ENCRYPTION_KEY="replace-with-a-long-random-secret" \
OOMOL_CONNECT_ADMIN_TOKEN="replace-with-an-admin-token" \
npm run dev
```

The runtime uses AES-256-GCM for provider credential records, OAuth client configuration, pending
OAuth state, and the completed response payload retained for an idempotent HTTP Action retry. The raw `Idempotency-Key`
is never stored; the database contains its hash and a request fingerprint. Claim identifiers,
state, timestamps, and expiry are also stored as unencrypted metadata. The encryption key is not
stored by OpenConnector; if it is lost, encrypted records cannot be recovered.

### A key for each owner

`OOMOL_CONNECT_ENCRYPTION_KEY` is the master key. Each owner also gets a random data key the first time
something is stored for them, and the database holds it only encrypted with the master key. What belongs
to an owner is encrypted with that owner's key: credentials, pending sign-ins, saved Action responses and
trigger subscriptions. Secrets that belong to no person stay under the master key: OAuth client settings,
the SaaS project and Marketplace API keys, and private links. Every encrypted value is tied to its record,
and an owner's values also to the owner, so a value copied or moved elsewhere in the database does not
open. None of this protects against someone who holds both the database and the master key. Run records
and runtime token hashes are not encrypted.

Stop all runtime instances, then replace one owner's key and re-encrypt what that owner stored:

```bash
npm run runtime:data -- rotate-owner-key --owner <owner id>
```

Stop all runtime instances too before deleting an owner, since a write still in flight would make the
owner a new key. This deletes an owner's key, connections, pending sign-ins, saved responses, trigger subscriptions and runtime
tokens:

```bash
npm run runtime:data -- delete-owner --owner <owner id> --yes
```

Run records and the link between a Slack identity and the owner are kept. Subscriptions registered with a
provider are not removed there, so remove the owner's triggers first. SaaS accounts are queued for the
usual cleanup. A backup taken earlier still holds the owner's wrapped key and values, so **those copies stay
readable to whoever has the master key until the backups are gone**.

### Upgrading from values encrypted without an owner

Values written by an earlier version (`enc:v1:` and `enc:worker:v1:`) name no owner or record and are
refused with an error that says so. There is no conversion: remove the stored data with
`npm run runtime:data -- reset --yes` and connect the accounts again.

The server refuses to start without `OOMOL_CONNECT_ENCRYPTION_KEY`. Records written without a key by an
earlier installation are plaintext, and are refused once a key is set. Convert them with
`npm run runtime:data -- rotate-key`, with `OOMOL_CONNECT_ENCRYPTION_KEY` unset and
`OOMOL_CONNECT_NEW_ENCRYPTION_KEY` set to the key. Action responses may contain sensitive provider data, so treat
`connect.sqlite`, PostgreSQL, MongoDB, or D1 as a sensitive data store even after a response is no longer eligible
for replay.

Completed idempotent Action responses remain eligible for replay for 24 hours. Expired idempotency
records are deleted opportunistically when a later idempotent Action request claims a key; the
24-hour replay window is not a guarantee of physical deletion by that deadline.

## Credential Fields

Credential fields are declared by each provider's catalog `auth` metadata. The runtime treats that
metadata as the contract for local API requests:

- `api_key` connections always require `values.apiKey`.
- `api_key` connections may declare additional `extraFields`.
- `custom_credential` connections require exactly the provider-declared `fields`.
- `oauth2` client config may declare additional `clientConfigFields`.

All submitted string values are trimmed. Empty strings are treated as missing. Unknown submitted
fields are rejected instead of being silently stored, because credential forms, scripts, and provider
definitions should fail fast when they drift.

Inspect a provider before writing setup scripts:

```bash
curl -s http://localhost:3000/api/providers/github \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

## Connection Identity

When a provider can cheaply validate credentials against a current-user or current-account endpoint,
its validator stores a stable connection profile:

- `accountId`: provider-side user, workspace, bot, account, or token identifier.
- `displayName`: human-readable account label.
- `grantedScopes`: provider-native scopes granted to the credential, when known.

The runtime exposes this profile in `/api/connections`, MCP action discovery, action agent guides,
and recent run logs. Agents should use it to understand which account an action will run as; raw
provider tokens are never exposed.

An OAuth connection also carries `oauthAuthorizationId` in `/api/connections`: the `state` of the
callback that completed its consent. It changes only when a new consent completes, never on token
refresh, so a caller can tell a fresh grant from the credential it replaced. Connections made
before this field existed omit it.

Check current connections:

```bash
curl -s http://localhost:3000/api/connections \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

## API Key Connections

Create or replace the default API key connection:

```bash
curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","values":{"apiKey":"github_pat_..."}}'
```

Create or replace a named API key connection:

```bash
curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","connectionName":"work","values":{"apiKey":"github_pat_..."}}'
```

The accepted keys are `apiKey` plus the provider's `auth[].extraFields`.

Execute an action with the default connection:

```bash
curl -s -X POST http://localhost:3000/v1/actions/github.get_current_user \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

## Custom Credential Connections

Create or replace the default custom credential connection:

```bash
curl -s -X PUT http://localhost:3000/api/connections/example \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"custom_credential","values":{"host":"localhost","password":"..."}}'
```

The accepted keys come from the provider's `auth[].fields`.

## OAuth2 Connections

OAuth2 providers require your own provider OAuth app. List OAuth-capable providers and copy the
`expectedRedirectUri` for the service:

```bash
curl -s http://localhost:3000/api/oauth/configs \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN"
```

Paste that exact callback URL into the provider OAuth app. With the default port, GitHub uses:

```text
http://localhost:3000/oauth/callback
```

If the browser reaches the runtime through another origin, set `OOMOL_CONNECT_ORIGIN` before
starting the runtime:

```bash
OOMOL_CONNECT_ORIGIN="https://your-tunnel.example" npm run dev
```

Then use the new `expectedRedirectUri` returned by `/api/oauth/configs`.

Store the local client configuration:

```bash
curl -s -X PUT http://localhost:3000/api/oauth/configs/github \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"clientId":"...","clientSecret":"..."}'
```

By default, authorization requests include every scope declared by the provider. A deployment that
needs a smaller permission surface can save `requestedScopes` with the OAuth client configuration:

```bash
curl -s -X PUT http://localhost:3000/api/oauth/configs/github \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"clientId":"...","clientSecret":"...","requestedScopes":["read:user"]}'
```

Every requested scope must come from the provider's declared `auth[].scopes`. The runtime rejects
unknown scopes instead of silently expanding authorization. Omit `requestedScopes` to keep the
provider defaults; when present, the array must contain at least one scope. Config summaries expose
both `requestedScopes` and the resulting `effectiveScopes`.

A provider whose OAuth app is registered with a different redirect URI, for example a native app's
custom scheme, can save it as `redirectUri` with the client configuration:

```bash
curl -s -X PUT http://localhost:3000/api/oauth/configs/example \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"clientId":"...","clientSecret":"...","redirectUri":"myapp://oauth/callback"}'
```

The value must be an absolute URI without user info or a fragment, and it is sent exactly as saved.
Custom schemes are accepted; `javascript:`, `vbscript:`, `data:`, `file:`, `blob:`, and `about:` are
rejected. The authorization request and the code exchange both send it, and `expectedRedirectUri`
reports it so you can register that value with the provider. Omit it or send an empty string to use
the runtime callback again; each `PUT` replaces the whole configuration, so include `redirectUri`
whenever you save the configuration. The runtime's `/oauth/callback` route is unchanged: the app that
owns the redirect forwards the provider's callback query (`code` and `state`, or `error`) to it.
Other providers keep the runtime callback.

Some providers declare additional OAuth client fields in `auth[].clientConfigFields`; send those as
`extra`.

Start authorization:

```bash
curl -s -X POST http://localhost:3000/api/oauth/authorizations \
  -H 'x-oo-connector-owner: local-admin' \
  -H 'content-type: application/json' \
  -d '{"service":"github"}'
```

Open the returned `authorizationUrl` in a browser. After the provider redirects to the local
callback URL, the runtime stores the OAuth credential as the default connection.

The console can start a connection-scoped OAuth flow with a custom app without changing the global
config. Set `OOMOL_CONNECT_ALLOWED_CUSTOM_OAUTH` to `*` or a comma-separated provider list, and set
`OOMOL_CONNECT_ENCRYPTION_KEY`. Then include `clientId` and, when required by the provider,
`clientSecret` (plus provider-declared `extra` or `secretExtra` fields) in the existing OAuth
authorization request:

```bash
curl -s -X POST http://localhost:3000/api/oauth/authorizations \
  -H 'x-oo-connector-owner: local-admin' \
  -H 'content-type: application/json' \
  -d '{"service":"github","connectionName":"work","clientId":"...","clientSecret":"..."}'
```

Connection-scoped OAuth client requests may include the same validated `requestedScopes` subset.

The callback URL is still the deployment's `/oauth/callback` (for example,
`https://connect.example.com/oauth/callback`), and the connection keeps the supplied app values
for future token refreshes. Omitting all client fields continues to use the global config.

To store the OAuth credential as a named connection, include `connectionName` when starting
authorization:

```bash
curl -s -X POST http://localhost:3000/api/oauth/authorizations \
  -H 'x-oo-connector-owner: local-admin' \
  -H 'content-type: application/json' \
  -d '{"service":"github","connectionName":"work"}'
```

Protect the selected runtime database like any other store containing API keys or OAuth tokens.

### Private Account Links

An administrator can hand one Slack person a link that connects their own provider account. Each Slack
workspace and user pair gets one permanent connection owner, created on first use.

```bash
curl -s -X POST http://localhost:3000/api/oauth/private-links \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"workspaceId":"T0123ABCD","userId":"U0123ABCD","service":"github",
       "connectionName":"default","scopes":["read:user","repo"],"displayName":"Sam"}'
```

The answer holds the link (`url`), the owner it connects (`ownerId`) and `expiresAt`. `scopes` is the
complete list to ask the provider for: nothing is added, so include every scope the provider always
requires. An OAuth connection that already has this `connectionName` is replaced; a connection of another
kind under that name, such as an API key, makes the link refused.

The person goes through these steps:

1. The link opens a page that names no person, workspace, provider or connection. It asks them to sign in
   with Slack.
2. Slack sends them back. Only when the Slack user id and workspace id are the ones the link was made for
   does a page name the provider, the person, the workspace, the connection and the scopes.
3. When they press the button the link is spent and starts one sign-in at the provider, which only that
   browser can finish.

Any failure before step 3, such as a cancelled or wrong Slack account, leaves the link unused. A link
expires after 15 minutes and cannot be used twice. The Slack sign-in must finish within 10 minutes, and
the button must then be pressed within 5.

#### What a link holder can do

Someone who has another person's unused link cannot see whom it is for or what it connects, and cannot use
it: that takes a Slack sign-in as that person. They can start Slack sign-ins with it, which neither spends
the link nor shows anything about it.

Nor can someone use their own link to get hold of another person's account. The other person's Slack sign-in
does not match the link, and a sign-in at the provider that the sender started can be finished only in the
sender's browser.

Two things remain:

- Sign in with Slack proves the Slack account, not the person at the keyboard. Whoever can sign in to the
  person's Slack account, or uses a browser already signed in to it, can connect a provider account to that
  person's owner.
- A person can be talked into opening a link and connecting an account that is not theirs, such as one whose
  password someone else gave them. The person's actions then run in that account.

#### Set up Sign in with Slack

In a Slack app (an existing one can be used), under **OAuth & Permissions**, add the redirect URL
`<origin>/oauth/link/slack/callback`, where `<origin>` is `OOMOL_CONNECT_ORIGIN` with any mount path. The
sign-in asks for the `openid` scope only. Copy the client id and client secret from **Basic Information**.
Set the secret the same way as the other secrets, such as `wrangler secret put` on Cloudflare. Neither the
Slack code nor its tokens are stored.

Private links need:

- `OOMOL_CONNECT_ORIGIN`, set to the public HTTPS origin. HTTP is accepted on loopback only.
- `OOMOL_CONNECT_ENCRYPTION_KEY`, which also signs the links. Changing it voids links not yet used.
- `OOMOL_CONNECT_SLACK_CLIENT_ID` and `OOMOL_CONNECT_SLACK_CLIENT_SECRET`, from the Slack app above. No
  setting turns the Slack check off.
- An OAuth client for the provider whose redirect URI is `<origin>/oauth/callback`.

Without them the endpoint and the page answer 503 or name what is wrong. Request logs outside this
runtime, such as a reverse proxy's, can record the link and the codes Slack and the provider send back; keep
query strings out of them.

## App Approvals

An administrator can register more than one app and give each its own key. An app can use a person's
connection only after that person (or, through a link an administrator made for them, the account they
link) approved that app for that connection and those actions. Registering apps requires an admin token.

```bash
curl -s -X POST http://localhost:3000/api/client-apps \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"Report bot"}'
```

The answer holds the app's `id` and its `key` (`oca_...`). The key is shown this once and only its hash is
stored. Removing the app (`DELETE /api/client-apps/{id}`) ends the key and its approvals. There is no key
rotation: remove the app and register it again, and its users approve it again.

### What an app key reaches

Two routes, and it is refused with `403` on every other route that is not public, including the proxy,
triggers, MCP, file downloads and everything under `/api`:

- `POST /v1/actions/{actionId}`, naming the person's connection owner in `x-oo-connector-owner`. The
  connection is picked as for any other caller (`x-oo-connector-alias`, `x-oo-connector-app-id`).
- `POST /v1/approval-links`, to ask a person to approve the app.

Without an approval for that owner, connection and action the answer is `403 app_approval_required`. It is
the same whether the person, the connection or the approval is missing. Only connections this runtime holds
the credential of can be approved: providers that need no credential, SaaS and Marketplace connections are
refused to apps. The deployment's Action policy still applies.

### How a person approves an app

- The app asks for a link for one Slack person, one connection and a list of actions. The page is a
  [private link](#private-account-links): it opens only for that person after Sign in with Slack, works once
  and expires after 15 minutes. It names the app, the connected account and the exact actions.
- Or an administrator adds `appId` and `actions` to `POST /api/oauth/private-links`. Linking the account
  then approves that app and no other.

```bash
curl -s -X POST http://localhost:3000/v1/approval-links \
  -H "authorization: Bearer $APP_KEY" \
  -H 'content-type: application/json' \
  -d '{"workspaceId":"T0123ABCD","userId":"U0123ABCD","service":"github",
       "connectionName":"default","actions":["github.get_current_user"]}'
```

The app is always the one whose key asks; a body that names an `appId` is refused. The answer holds `url`,
`ownerId` and `expiresAt`, and is the same whether or not that person has such a connection.

An approval names exact action ids, at most 50. Approving again replaces it. It belongs to the provider
account the person saw: reconnecting the connection to another account ends it. Where the provider gives no
verified account id, any reconnect ends it. A Google connection refuses a reconnect to another account or YouTube
channel instead; see [Adding scopes later](google-oauth.md#adding-scopes-later).

### Scheduled jobs

An app marks a scheduled job's request with `x-oo-connector-scheduled: true` (any value but `false`
counts). Such a request is refused unless the person ticked the scheduled-jobs box when approving. The box
starts unticked. This runtime cannot tell a scheduled request that is not marked from any other, so the
switch protects people only with apps that mark their jobs.

### Withdrawing

A person sees and withdraws their approvals on a private page, which an administrator makes a link to with
`POST /api/oauth/approval-pages` (`workspaceId`, `userId`). An administrator lists all approvals with
`GET /api/app-approvals` and withdraws any with `DELETE /api/app-approvals/{id}`. Withdrawal applies to the
next request, including one that repeats an idempotency key with a saved answer. A provider request already
sent is not undone.

Run records name the app that made each run.

## Selecting A Connection For Execution

The default connection is used when no alias is provided:

```bash
curl -s -X POST http://localhost:3000/v1/actions/github.get_current_user \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

If a named connection already exists, select it with `x-oo-connector-alias`:

```bash
curl -s -X POST http://localhost:3000/v1/actions/github.get_current_user \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'x-oo-connector-alias: work' \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

The `alias` query parameter is also accepted:

```bash
curl -s -X POST "http://localhost:3000/v1/actions/github.get_current_user?alias=work" \
  -H "authorization: Bearer $OOMOL_CONNECT_RUNTIME_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{}}'
```

Persistent runtime tokens may further restrict this selection with `allowedConnections`. An omitted
or empty list leaves every stored connection available. Entries are the stable, opaque IDs returned
when connections are created or listed. The alias above selects the `work` connection, whose `id`
must be granted; an unnamed request selects the default connection and requires its ID. Other
connections return `403 connection_not_allowed` before the credential is loaded. Virtual `no_auth`
connections do not require a grant.

Example: keep a shared default GitHub connection and a `work` connection, then issue one
unrestricted token and one work-only token:

```bash
curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","values":{"apiKey":"github_pat_default"}}'

curl -s -X PUT http://localhost:3000/api/connections/github \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"authType":"api_key","connectionName":"work","values":{"apiKey":"github_pat_work"}}'

curl -s -X POST http://localhost:3000/api/runtime-tokens \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"shared-client","allowedActions":[],"blockedActions":[],"allowedProxies":[]}'

curl -s -X POST http://localhost:3000/api/runtime-tokens \
  -H 'x-oo-connector-owner: local-admin' \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"work-client","allowedActions":[],"blockedActions":[],"allowedProxies":[],"allowedConnections":["<work-connection-id>"]}'
```

## Reset And Key Rotation

Reset Node runtime data in the selected SQLite, PostgreSQL or MongoDB database:

```bash
npm run runtime:data -- reset --yes
```

Rotate the Node runtime data-encryption key:

```bash
OOMOL_CONNECT_ENCRYPTION_KEY="old-secret" \
OOMOL_CONNECT_NEW_ENCRYPTION_KEY="new-secret" \
npm run runtime:data -- rotate-key
```

Remove Node runtime data encryption only when you intentionally want plaintext storage:

```bash
OOMOL_CONNECT_ENCRYPTION_KEY="old-secret" \
npm run runtime:data -- rotate-key --plain
```

For PostgreSQL, set `OOMOL_CONNECT_DATABASE_URL` on the reset or rotate command. The schema must
already be initialized with `npm run runtime:migrate`. Changing the master key re-encrypts the owners'
keys and the secrets that belong to no person, and leaves what owners stored as it is. Turning encryption
on or off rewrites every stored secret. Private links not yet used are voided. If a value cannot be
opened, nothing changes.
Idempotency key hashes, request fingerprints, claim state, and timestamps remain unencrypted
metadata. Pause all Node runtime instances before resetting data or rotating a PostgreSQL or MongoDB
encryption key. For MongoDB, set `OOMOL_CONNECT_DATABASE_URL` in the same way; there is no schema to
initialize first.

`runtime:data` supports the Node SQLite, PostgreSQL and MongoDB backends. For Cloudflare, back up and restore
D1/R2 directly with Cloudflare tooling.

## OAuth Token Refresh

OAuth access tokens are refreshed automatically when they are expired and the provider issued a
refresh token. Refreshed credentials are written back to the selected Node runtime database, using
encryption when `OOMOL_CONNECT_ENCRYPTION_KEY` is configured.

Google can also refuse an access token that has not expired, for example after the user removes the
app's access. When an action or proxy request to a Google API host answers 401 to the connection's
current token, the runtime refreshes once and sends that one HTTP request again (never the whole
action, and never a streamed body):

| Refresh result                        | Response                                                     | Connection        |
| ------------------------------------- | ------------------------------------------------------------ | ----------------- |
| A new token, and the request succeeds | the normal result                                            | `active`          |
| `invalid_grant`                       | `oauth_reauth_required`                                      | `reauth_required` |
| Any other failure                     | `oauth_token_refresh_failed`                                 | `active`          |
| A new token, still refused            | `authorization_failed`, naming a possibly missing permission | `active`          |

Triggers and other providers do not do this.

If a token is expired and no refresh token is available, reconnect the provider from the local
runtime. Providers such as Google may require authorization parameters that request offline access;
provider definitions should include those parameters when refresh tokens are expected.

## Local API Access

The server binds to `127.0.0.1` by default. Set `HOST=0.0.0.0` only when the runtime must be
reachable from outside the local machine or container.

The server refuses to start without an admin bearer token (and an encryption key):

```bash
OOMOL_CONNECT_ADMIN_TOKEN="replace-with-an-admin-token" \
OOMOL_CONNECT_ENCRYPTION_KEY="replace-with-a-long-random-secret" \
npm run dev
```

Admin clients calling `/api` or `/docs` should send:

```text
Authorization: Bearer replace-with-an-admin-token
```

Create runtime tokens for `/v1` and `/mcp` callers with
`POST /api/runtime-tokens`. The token is shown once when created; only a hash is stored in the
selected runtime database.
Runtime clients should send `Authorization: Bearer oct_...`. Persistent tokens configure Action
rules, provider proxy grants, and optional connection grants independently. Their `allowedProxies`
list is empty by default, which denies `/v1/proxy/:service`; add a provider service or `*` only when
that client needs proxy access. Omit `allowedConnections` or send `[]` on create to grant every connection
of the token's owner. Updates must send the field so a PUT cannot drop an existing restriction. A
non-empty list is an exact allowlist of stable, opaque IDs returned by the connection APIs; unnamed
requests select the provider's default connection and are denied unless its ID is listed. Virtual
`no_auth` connections do not require a grant. HTTP, MCP, and proxy callers receive
`connection_not_allowed` before lookup. Runtime discovery is filtered; `GET /api/connections` and
Action `agent.md` guides are not.

`OOMOL_CONNECT_RUNTIME_TOKEN` is still accepted by the server, but it has no
[owner](runtime-api.md#connection-owners) and cannot run actions or reach connections.

## Action Policy

Use `OOMOL_CONNECT_ALLOWED_ACTIONS` to expose only selected actions to HTTP and MCP execution:

```bash
OOMOL_CONNECT_ALLOWED_ACTIONS="hackernews.*,github.get_current_user" npm run dev
```

Use `OOMOL_CONNECT_BLOCKED_ACTIONS` to deny specific actions even when a broader allowlist includes
them:

```bash
OOMOL_CONNECT_ALLOWED_ACTIONS="github.*" \
OOMOL_CONNECT_BLOCKED_ACTIONS="github.delete_repository" \
npm run dev
```

Provider proxy requests use separate service-level policy variables because `/v1/proxy/:service`
can reach provider API endpoints beyond the curated action catalog. Action policy and proxy policy
are independent: the action variables never restrict proxies, and the proxy variables never restrict
actions. At the deployment and runtime layers, every provider proxy is allowed until you restrict it:

```bash
OOMOL_CONNECT_ALLOWED_PROXIES="github" npm run dev
```

Persistent runtime tokens must also grant the requested provider through their independent
`allowedProxies` list. Token grants intersect with the deployment and runtime proxy policy and
cannot widen it. An empty token proxy grant denies every provider proxy.

Set `OOMOL_CONNECT_BLOCKED_PROXIES="*"` to disable `/v1/proxy/:service` entirely. Restrict both
surfaces when you want both restricted:

```bash
OOMOL_CONNECT_ALLOWED_ACTIONS="github.get_current_user" \
OOMOL_CONNECT_ALLOWED_PROXIES="github" \
npm run dev
```

Use `OOMOL_CONNECT_BLOCKED_PROXIES` to deny provider proxies even when `OOMOL_CONNECT_ALLOWED_PROXIES`
contains `*`:

```bash
OOMOL_CONNECT_ALLOWED_PROXIES="*" \
OOMOL_CONNECT_BLOCKED_PROXIES="github" \
npm run dev
```

Action policy entries are comma-separated action ids. A provider-wide wildcard such as `gmail.*`
matches all actions for that provider, and a bare `*` matches every action. Proxy policy entries are
comma-separated provider service names, or `*` for all provider proxies.
