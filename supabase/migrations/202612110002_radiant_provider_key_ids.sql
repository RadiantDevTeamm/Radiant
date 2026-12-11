-- Allow multiple independently encrypted keys for the same provider and user.
-- Existing rows (if any) retain their credentials and receive a stable legacy key id.
alter table public.radiant_provider_keys
  add column if not exists key_id text;

update public.radiant_provider_keys
set key_id = 'legacy:' || provider
where key_id is null;

alter table public.radiant_provider_keys
  alter column key_id set not null;

alter table public.radiant_provider_keys
  drop constraint if exists radiant_provider_keys_pkey;

alter table public.radiant_provider_keys
  add constraint radiant_provider_keys_pkey primary key (user_id, key_id);

create index if not exists radiant_provider_keys_user_provider_idx
  on public.radiant_provider_keys (user_id, provider);
