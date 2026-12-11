-- Radiant Router: encrypted per-user provider credentials.
-- Run with the Supabase SQL editor or Supabase CLI migrations.

create table if not exists public.radiant_provider_keys (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in (
    'openai', 'anthropic', 'gemini', 'groq', 'perplexity',
    'kimi', 'deepseek', 'mistral', 'openrouter'
  )),
  key_ciphertext text not null,
  key_iv text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

alter table public.radiant_provider_keys enable row level security;

-- No client-side policies are intentionally defined. Only the Edge Function,
-- using the service-role key, may read or mutate encrypted credentials.
revoke all on table public.radiant_provider_keys from public, anon, authenticated;
grant all on table public.radiant_provider_keys to service_role;

create index if not exists radiant_provider_keys_user_id_idx
  on public.radiant_provider_keys (user_id);
