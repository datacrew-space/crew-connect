# Release notes

## Unreleased

### Added

- A private link can add scopes to a Google connection: it asks for what was already granted as well. Send-only
  Gmail can name its account when the link also asks for `openid email`.
- Registered apps with a key each. An app runs actions for a person only after that person approved it for
  that connection and those actions, and they or an administrator can withdraw it. A private link made
  before this change is refused: make a new one. See
  [App Approvals](docs/credentials.md#app-approvals).

### Changed

- A Google connection can be reconnected only with the same account and YouTube channel, and keeps its refresh
  token when Google sends none. One whose account Google never named must be disconnected first. A YouTube
  connection is now identified by its channel, so its first reconnect ends app approvals once. See
  [Adding scopes later](docs/google-oauth.md#adding-scopes-later).
- **Breaking:** each owner's stored secrets are encrypted with a key of their own, wrapped by
  `OOMOL_CONNECT_ENCRYPTION_KEY`, and every encrypted value is tied to its record. Values written by an
  earlier version are refused: run `npm run runtime:data -- reset --yes` and connect the accounts again.
  `runtime:data` gains `rotate-owner-key` and `delete-owner`.
- The standalone server now defaults to lazy catalog schemas, matching the embedded
  runtime. Action metadata stays in memory while schemas are read from catalog files
  on demand. This reduces startup work and resident memory; the first access to an
  uncached provider schema performs a file read. API response content is unchanged.
  Set `OOMOL_CONNECT_CATALOG_LAZY_SCHEMAS=false` for the previous eager-loading
  behavior, or pass `lazySchemas: false` when embedding the runtime. Keep the catalog
  files available throughout the runtime's lifetime.
