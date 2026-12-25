-- Added for crew-connect. See NOTICE.md.
-- People known from Slack, each with one permanent owner id, and the private links already used.
create table slack_people (
  workspace_id text not null,
  user_id text not null,
  owner text not null unique,
  created_at text not null,
  primary key (workspace_id, user_id)
);

create table spent_links (
  id text primary key,
  expires_at text not null
);

create index spent_links_expires_at on spent_links (expires_at);
