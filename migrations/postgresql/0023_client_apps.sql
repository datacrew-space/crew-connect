-- Added for crew-connect. See NOTICE.md.
-- The apps an administrator registered. Only the hash of each key is stored.
create table client_apps (
  id text primary key,
  name text not null,
  key_hash text not null,
  created_at text not null
);
create unique index client_apps_key_hash on client_apps (key_hash);
-- What one person let one app do with one of their connections.
create table app_approvals (
  id text primary key,
  app_id text not null,
  owner text not null,
  connection_id text not null,
  service text not null,
  connection_name text not null,
  account_id text,
  actions text not null,
  scheduled integer not null,
  created_at text not null
);
create unique index app_approvals_app_connection on app_approvals (app_id, owner, connection_id);
create index app_approvals_owner on app_approvals (owner);
create index app_approvals_connection on app_approvals (connection_id);
