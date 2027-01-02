-- Added for crew-connect. See NOTICE.md.
-- One data key for each owner, stored only wrapped by the service key.
create table owner_keys (
  owner text primary key,
  wrapped_key text not null,
  created_at text not null
);
