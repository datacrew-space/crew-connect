-- Added for crew-connect. See NOTICE.md.
-- Every connection, sign-in, runtime token, run record and idempotency record gets one owner.
-- Existing rows move to the reserved owner 'local-admin'. The column has no default afterwards, so a write that
-- names no owner fails. One-way: an earlier release cannot write to these tables.
create table connections_next (
  owner text not null,
  id text not null unique,
  service text not null,
  connection_name text not null,
  value text not null,
  updated_at text not null,
  revision text not null default '',
  source text not null default 'local' check (source in ('local', 'saas')),
  managed_project_id text,
  provider_config_id text,
  external_user_id text,
  remote_account_id text,
  local_request_id text,
  provider_account_id text,
  primary key (owner, service, connection_name)
);
insert into connections_next
  select 'local-admin', id, service, connection_name, value, updated_at, revision, source, managed_project_id,
    provider_config_id, external_user_id, remote_account_id, local_request_id, provider_account_id
  from connections;
drop table connections;
alter table connections_next rename to connections;
create index connections_managed_project on connections (managed_project_id);

create table connection_retirements_next (
  owner text not null,
  service text not null,
  connection_name text not null,
  generation text not null,
  primary key (owner, service, connection_name)
);
insert into connection_retirements_next
  select 'local-admin', service, connection_name, generation from connection_retirements;
drop table connection_retirements;
alter table connection_retirements_next rename to connection_retirements;

drop index connection_requests_connection;
create index connection_requests_connection on connection_requests (owner, service, connection_name);

create table oauth_states_next (
  state text primary key,
  value text not null,
  created_at text not null,
  service text,
  connection_name text,
  owner text not null
);
insert into oauth_states_next
  select state, value, created_at, service, connection_name, 'local-admin' from oauth_states;
drop table oauth_states;
alter table oauth_states_next rename to oauth_states;
create index oauth_states_connection on oauth_states (owner, service, connection_name);

create table runtime_tokens_next (
  id text primary key,
  name text not null,
  token_hash text not null unique,
  created_at text not null,
  last_used_at text,
  revoked_at text,
  allowed_actions text not null default '[]',
  blocked_actions text not null default '[]',
  allowed_proxies text not null default '[]',
  allowed_connections text not null default '[]',
  allowed_triggers text not null default '[]',
  owner text not null
);
insert into runtime_tokens_next
  select id, name, token_hash, created_at, last_used_at, revoked_at, allowed_actions, blocked_actions,
    allowed_proxies, allowed_connections, allowed_triggers, 'local-admin'
  from runtime_tokens;
drop table runtime_tokens;
alter table runtime_tokens_next rename to runtime_tokens;

create table runs_next (
  id text primary key,
  action_id text not null,
  started_at text not null,
  completed_at text not null,
  ok integer not null,
  value text not null,
  service text,
  caller text,
  owner text not null
);
insert into runs_next
  select id, action_id, started_at, completed_at, ok, value, service, caller, 'local-admin' from runs;
drop table runs;
alter table runs_next rename to runs;
create index runs_started_at_id_idx on runs (started_at desc, id desc);
create index runs_service_started_at_id_idx on runs (service, started_at desc, id desc);
create index runs_action_id_started_at_id_idx on runs (action_id, started_at desc, id desc);
create index runs_caller_started_at_id_idx on runs (caller, started_at desc, id desc);
create index runs_ok_started_at_id_idx on runs (ok, started_at desc, id desc);
create index runs_owner_started_at_id_idx on runs (owner, started_at desc, id desc);

create table idempotency_records_next (
  owner text not null,
  key_hash text not null,
  claim_id text not null,
  request_hash text not null,
  state text not null check (state in ('in_progress', 'completed')),
  response_value text,
  created_at text not null,
  expires_at text not null,
  primary key (owner, key_hash),
  check (
    (state = 'in_progress' and response_value is null)
    or (state = 'completed' and response_value is not null)
  )
);
insert into idempotency_records_next
  select 'local-admin', key_hash, claim_id, request_hash, state, response_value, created_at, expires_at
  from idempotency_records;
drop table idempotency_records;
alter table idempotency_records_next rename to idempotency_records;
create index idempotency_records_expires_at_idx on idempotency_records (expires_at);

create table trigger_subscriptions_next (
  id text primary key,
  mode text not null,
  token_id text not null,
  connection_id text not null,
  trigger_id text not null,
  status text not null,
  reconcile_at bigint not null,
  maintenance_at bigint not null default 0,
  lease_owner text,
  lease_until bigint,
  value text not null,
  owner text not null
);
insert into trigger_subscriptions_next
  select id, mode, token_id, connection_id, trigger_id, status, reconcile_at, maintenance_at, lease_owner,
    lease_until, value, 'local-admin'
  from trigger_subscriptions;
drop table trigger_subscriptions;
alter table trigger_subscriptions_next rename to trigger_subscriptions;
create index trigger_subscriptions_connection on trigger_subscriptions (connection_id, status);
create index trigger_subscriptions_maintenance on trigger_subscriptions (status, maintenance_at);
