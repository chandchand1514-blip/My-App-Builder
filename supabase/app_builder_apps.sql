-- Run once in the My-App-Builder Supabase project's SQL Editor.
create table if not exists public.app_builder_apps (
  id uuid primary key,
  owner_id uuid not null,
  build_id text not null unique,
  app_name text not null,
  package_name text not null,
  config jsonb not null default '{}'::jsonb,
  source_repo_token text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists app_builder_apps_owner_created_idx
  on public.app_builder_apps (owner_id, created_at desc);
alter table public.app_builder_apps enable row level security;
-- No anon/public policies: backend uses the Supabase Secret key only.