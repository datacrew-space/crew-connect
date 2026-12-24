-- Added for crew-connect. See NOTICE.md.
-- Every connection, sign-in, runtime token, run record and idempotency record gets one owner.
-- Existing rows move to the reserved owner 'local-admin'. The column has no default afterwards, so a write that
-- names no owner fails. One-way: an earlier release cannot write to these tables.
alter table connections add column owner text not null default 'local-admin';
alter table connections alter column owner drop default;
alter table connection_retirements add column owner text not null default 'local-admin';
alter table connection_retirements alter column owner drop default;
alter table oauth_states add column owner text not null default 'local-admin';
alter table oauth_states alter column owner drop default;
alter table runtime_tokens add column owner text not null default 'local-admin';
alter table runtime_tokens alter column owner drop default;
alter table runs add column owner text not null default 'local-admin';
alter table runs alter column owner drop default;
alter table idempotency_records add column owner text not null default 'local-admin';
alter table idempotency_records alter column owner drop default;
alter table trigger_subscriptions add column owner text not null default 'local-admin';
alter table trigger_subscriptions alter column owner drop default;

alter table connections drop constraint connections_pkey;
alter table connections add primary key (owner, service, connection_name);
alter table connection_retirements drop constraint connection_retirements_pkey;
alter table connection_retirements add primary key (owner, service, connection_name);
alter table idempotency_records drop constraint idempotency_records_pkey;
alter table idempotency_records add primary key (owner, key_hash);

drop index connection_requests_connection;
create index connection_requests_connection on connection_requests (owner, service, connection_name);
drop index oauth_states_connection;
create index oauth_states_connection on oauth_states (owner, service, connection_name);
create index runs_owner_started_at_id_idx on runs (owner, started_at desc, id desc);
