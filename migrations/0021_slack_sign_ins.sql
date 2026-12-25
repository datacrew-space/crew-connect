-- Added for crew-connect. See NOTICE.md.
-- Sign in with Slack round trips of private links that are waiting for their return.
create table slack_sign_ins (
  state text primary key,
  browser_hash text not null,
  value text not null,
  expires_at text not null
);

create index slack_sign_ins_expires_at on slack_sign_ins (expires_at);
