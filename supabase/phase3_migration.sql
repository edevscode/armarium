-- ============================================================================
-- ARMARIUM — Phase 3 Security Migration (Zero-Knowledge Vault Metadata &
--            Additive Encrypted Item Columns)
-- Prerequisite: Phase 1 migration applied. Take a database backup before running.
-- No existing plaintext item data is overwritten or deleted by this migration:
--   * All existing items remain at encryption_version = 0 (legacy plaintext)
--     until each user sets their Vault Passphrase and completes verified
--     0 -> 1 -> 2 migration inside the application.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. PER-USER VAULT METADATA TABLE (WRAPPED DEK + KDF PARAMS ONLY)
--    Zero passphrases, zero raw DEKs, and zero raw recovery keys are stored.
-- ----------------------------------------------------------------------------

create table if not exists public.user_vaults (
  user_id uuid primary key references auth.users(id) on delete cascade,
  vault_version smallint not null default 1 check (vault_version = 1),
  kdf_alg text not null check (kdf_alg in ('argon2id')),
  kdf_params jsonb not null check (jsonb_typeof(kdf_params) = 'object'),
  kdf_salt text not null check (length(kdf_salt) > 0),
  wrapped_dek text not null check (length(wrapped_dek) > 0),
  wrap_iv text not null check (length(wrap_iv) > 0),
  recovery_wrapped_dek text check (recovery_wrapped_dek is null or length(recovery_wrapped_dek) > 0),
  recovery_wrap_iv text check (recovery_wrap_iv is null or length(recovery_wrap_iv) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_user_vaults_recovery_pair check (
    (recovery_wrapped_dek is null and recovery_wrap_iv is null)
    or (recovery_wrapped_dek is not null and recovery_wrap_iv is not null)
  )
);

drop trigger if exists set_user_vaults_updated_at on public.user_vaults;
create trigger set_user_vaults_updated_at
  before update on public.user_vaults
  for each row execute function public.handle_updated_at();

revoke all on table public.user_vaults from public, anon, authenticated;
grant select, insert, update, delete on table public.user_vaults to authenticated;

alter table public.user_vaults enable row level security;

drop policy if exists "Users can view own vault" on public.user_vaults;
create policy "Users can view own vault"
  on public.user_vaults for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own vault" on public.user_vaults;
create policy "Users can insert own vault"
  on public.user_vaults for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own vault" on public.user_vaults;
create policy "Users can update own vault"
  on public.user_vaults for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own vault" on public.user_vaults;
create policy "Users can delete own vault"
  on public.user_vaults for delete
  to authenticated
  using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 2. ADDITIVE ENCRYPTION COLUMNS & NULL-SAFE STATE CONSTRAINTS ON public.items
--    State machine:
--      0 = legacy plaintext (blocks authoritative; blocks_enc/blocks_iv NULL)
--      1 = encrypted & read-back verified (blocks_enc authoritative; legacy blocks preserved for rollback)
--      2 = encrypted & scrubbed (blocks_enc authoritative; legacy blocks = '[]')
-- ----------------------------------------------------------------------------

alter table public.items
  add column if not exists encryption_version smallint not null default 0,
  add column if not exists blocks_enc text,
  add column if not exists blocks_iv text,
  add column if not exists block_count integer not null default 0;

-- Backfill structural entry count for existing v0 rows so Explorer counts stay accurate without fetching blocks
update public.items
   set block_count = jsonb_array_length(blocks)
 where encryption_version = 0
   and block_count = 0
   and jsonb_array_length(blocks) > 0;

alter table public.items
  drop constraint if exists chk_items_block_count_nonneg,
  add constraint chk_items_block_count_nonneg
    check (block_count is not null and block_count >= 0),
  drop constraint if exists chk_items_blocks_enc_size,
  add constraint chk_items_blocks_enc_size
    check (blocks_enc is null or octet_length(blocks_enc) <= 524288),
  drop constraint if exists chk_items_encryption_state,
  add constraint chk_items_encryption_state
    check (
      encryption_version is not null
      and blocks is not null
      and (
        (encryption_version = 0 and blocks_enc is null and blocks_iv is null)
        or
        (encryption_version = 1 and blocks_enc is not null and blocks_iv is not null and length(blocks_enc) > 0 and length(blocks_iv) > 0)
        or
        (encryption_version = 2 and blocks_enc is not null and blocks_iv is not null and length(blocks_enc) > 0 and length(blocks_iv) > 0 and blocks = '[]'::jsonb)
      )
    );

-- ----------------------------------------------------------------------------
-- 3. POST-MIGRATION PRIVILEGE ASSERTION ON public.user_vaults
-- ----------------------------------------------------------------------------

do $$
declare
  v_bad text;
begin
  select string_agg(
    format('%s:%s:%s(grantable=%s)', c.relname,
           case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
           a.privilege_type, a.is_grantable),
    ', '
  )
  into v_bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join lateral aclexplode(c.relacl) a
  where n.nspname = 'public'
    and c.relname = 'user_vaults'
    and (
      a.grantee = 0
      or a.grantee::regrole::text = 'anon'
      or (
        a.grantee::regrole::text = 'authenticated'
        and (
          a.privilege_type not in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
          or a.is_grantable
        )
      )
    );

  if v_bad is not null then
    raise exception 'Phase 3 privilege verification failed on public.user_vaults: %', v_bad;
  end if;
end;
$$;

commit;

notify pgrst, 'reload schema';
