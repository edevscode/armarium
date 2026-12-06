-- ============================================================================
-- ARMARIUM — Phase 4 Security Migration (Encrypted Cloudinary Blobs &
--            Multi-User Storage Quota Ledger)
-- Prerequisite: Phase 1 and Phase 3 migrations applied. Take a database backup
--               before running.
-- Compatibility strategy (Option A):
--   * Existing legacy attachments stored inside items.blocks / blocks_enc
--     remain readable and deletable without altering Phase 4 quota accounting.
--   * All new uploads are encrypted client-side and tracked in public.user_blobs
--     with atomic per-user quota enforcement (default 100 MiB / user, 10 MiB max file).
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. PER-USER STORAGE QUOTA COLUMNS ON public.user_vaults
-- ----------------------------------------------------------------------------

alter table public.user_vaults
  add column if not exists storage_used_bytes bigint not null default 0,
  add column if not exists storage_quota_bytes bigint not null default 104857600;

alter table public.user_vaults
  drop constraint if exists chk_user_vaults_storage_used_nonneg,
  add constraint chk_user_vaults_storage_used_nonneg
    check (storage_used_bytes is not null and storage_used_bytes >= 0),
  drop constraint if exists chk_user_vaults_storage_quota_pos,
  add constraint chk_user_vaults_storage_quota_pos
    check (storage_quota_bytes is not null and storage_quota_bytes > 0);

-- ----------------------------------------------------------------------------
-- 2. ENCRYPTED BLOB LEDGER TABLE (public.user_blobs)
--    Tracks ONLY Phase 4 encrypted blobs under armarium/<user_id>/blobs/<uuid>.enc.
--    Legacy unencrypted attachments have no row here and never affect quota math.
-- ----------------------------------------------------------------------------

create table if not exists public.user_blobs (
  blob_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  public_id text not null unique,
  size_bytes bigint not null check (size_bytes is not null and size_bytes > 0 and size_bytes <= 10485760),
  status text not null default 'pending' check (status in ('pending', 'active')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_user_blobs_public_id_path check (
    public_id = ('armarium/' || user_id::text || '/blobs/' || blob_id::text || '.enc')
  )
);

create index if not exists idx_user_blobs_user_status
  on public.user_blobs (user_id, status);

drop trigger if exists set_user_blobs_updated_at on public.user_blobs;
create trigger set_user_blobs_updated_at
  before update on public.user_blobs
  for each row execute function public.handle_updated_at();

-- Protect quota columns on public.user_vaults from direct client tampering
-- while keeping Recovery Key re-wrap (UPDATE wrapped_dek) and vault setup working.
-- Must be SECURITY INVOKER so current_user reflects the actual calling role
-- (authenticated/anon vs postgres inside SECURITY DEFINER quota RPCs).
create or replace function public.protect_vault_quota_columns()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if current_user not in ('postgres', 'service_role', 'supabase_admin') then
    if tg_op = 'INSERT' then
      if new.storage_used_bytes is distinct from 0
         or new.storage_quota_bytes is distinct from 104857600 then
        raise exception 'Storage quota columns are server-managed';
      end if;
      -- Preserve existing blob usage if a vault was reset and recreated
      select coalesce(sum(b.size_bytes), 0)
        into new.storage_used_bytes
        from public.user_blobs b
       where b.user_id = new.user_id;
    elsif tg_op = 'UPDATE' then
      if new.storage_used_bytes is distinct from old.storage_used_bytes
         or new.storage_quota_bytes is distinct from old.storage_quota_bytes then
        raise exception 'Storage quota columns are server-managed';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_vault_quota_columns on public.user_vaults;
create trigger trg_protect_vault_quota_columns
  before insert or update on public.user_vaults
  for each row execute function public.protect_vault_quota_columns();

-- ----------------------------------------------------------------------------
-- 3. ATOMIC QUOTA LEDGER RPCs (service_role ONLY)
--    Uses SELECT ... FROM public.user_vaults FOR UPDATE to serialize concurrent
--    uploads/deletes per user without race conditions.
-- ----------------------------------------------------------------------------

create or replace function public.reserve_user_blob(
  p_user_id uuid,
  p_blob_id uuid,
  p_public_id text,
  p_size_bytes bigint
)
returns table (
  reserved boolean,
  used_bytes bigint,
  quota_bytes bigint,
  remaining_bytes bigint
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used bigint;
  v_quota bigint;
  v_reclaimed_stale bigint := 0;
begin
  if p_user_id is null or p_blob_id is null then
    raise exception 'Invalid user or blob identifier';
  end if;

  if p_size_bytes is null or p_size_bytes <= 0 or p_size_bytes > 10485760 then
    raise exception 'Attachment exceeds maximum allowed size (10 MiB)';
  end if;

  if p_public_id is distinct from ('armarium/' || p_user_id::text || '/blobs/' || p_blob_id::text || '.enc') then
    raise exception 'Invalid encrypted blob path';
  end if;

  select uv.storage_used_bytes, uv.storage_quota_bytes
    into v_used, v_quota
    from public.user_vaults uv
   where uv.user_id = p_user_id
   for update;

  if not found then
    raise exception 'Vault must be initialized before uploading encrypted attachments';
  end if;

  -- Reclaim abandoned pending reservations older than 15 minutes for this user
  with stale as (
    delete from public.user_blobs
     where user_id = p_user_id
       and status = 'pending'
       and created_at < now() - interval '15 minutes'
    returning size_bytes
  )
  select coalesce(sum(size_bytes), 0) into v_reclaimed_stale from stale;

  if v_reclaimed_stale > 0 then
    v_used := greatest(0::bigint, v_used - v_reclaimed_stale);
    update public.user_vaults
       set storage_used_bytes = v_used
     where user_id = p_user_id;
  end if;

  if v_used + p_size_bytes > v_quota then
    return query select false, v_used, v_quota, greatest(0::bigint, v_quota - v_used);
    return;
  end if;

  insert into public.user_blobs (blob_id, user_id, public_id, size_bytes, status)
  values (p_blob_id, p_user_id, p_public_id, p_size_bytes, 'pending');

  update public.user_vaults
     set storage_used_bytes = v_used + p_size_bytes
   where user_id = p_user_id;

  return query
    select true, v_used + p_size_bytes, v_quota, greatest(0::bigint, v_quota - (v_used + p_size_bytes));
end;
$$;

create or replace function public.finalize_user_blob(
  p_user_id uuid,
  p_blob_id uuid,
  p_confirmed_bytes bigint
)
returns table (
  used_bytes bigint,
  quota_bytes bigint
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used bigint;
  v_quota bigint;
  v_old_size bigint;
  v_next_used bigint;
begin
  if p_confirmed_bytes is null or p_confirmed_bytes <= 0 or p_confirmed_bytes > 10485760 then
    raise exception 'Invalid confirmed blob size';
  end if;

  select uv.storage_used_bytes, uv.storage_quota_bytes
    into v_used, v_quota
    from public.user_vaults uv
   where uv.user_id = p_user_id
   for update;

  if not found then
    raise exception 'Vault not found';
  end if;

  select b.size_bytes
    into v_old_size
    from public.user_blobs b
   where b.blob_id = p_blob_id
     and b.user_id = p_user_id
     and b.status = 'pending'
   for update;

  if not found then
    raise exception 'Pending blob reservation not found';
  end if;

  v_next_used := greatest(0::bigint, v_used + (p_confirmed_bytes - v_old_size));
  if v_next_used > v_quota then
    raise exception 'Storage quota exceeded during finalization';
  end if;

  update public.user_blobs
     set size_bytes = p_confirmed_bytes,
         status = 'active'
   where blob_id = p_blob_id
     and user_id = p_user_id
     and status = 'pending';

  update public.user_vaults
     set storage_used_bytes = v_next_used
   where user_id = p_user_id;

  return query select v_next_used, v_quota;
end;
$$;

create or replace function public.release_user_blob(
  p_user_id uuid,
  p_blob_id uuid
)
returns table (
  released boolean,
  used_bytes bigint,
  quota_bytes bigint
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used bigint := 0;
  v_quota bigint := 104857600;
  v_has_vault boolean := false;
  v_size bigint;
begin
  select uv.storage_used_bytes, uv.storage_quota_bytes
    into v_used, v_quota
    from public.user_vaults uv
   where uv.user_id = p_user_id
   for update;
  v_has_vault := found;

  delete from public.user_blobs
   where blob_id = p_blob_id
     and user_id = p_user_id
     and status = 'pending'
  returning size_bytes into v_size;

  if v_size is not null then
    v_used := greatest(0::bigint, v_used - v_size);
    if v_has_vault then
      update public.user_vaults
         set storage_used_bytes = v_used
       where user_id = p_user_id;
    end if;
    return query select true, v_used, v_quota;
    return;
  end if;

  return query select false, v_used, v_quota;
end;
$$;

create or replace function public.delete_user_blob(
  p_user_id uuid,
  p_public_id text
)
returns table (
  reclaimed boolean,
  reclaimed_bytes bigint,
  used_bytes bigint,
  quota_bytes bigint
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used bigint := 0;
  v_quota bigint := 104857600;
  v_has_vault boolean := false;
  v_size bigint;
begin
  select uv.storage_used_bytes, uv.storage_quota_bytes
    into v_used, v_quota
    from public.user_vaults uv
   where uv.user_id = p_user_id
   for update;
  v_has_vault := found;

  -- Only Phase 4 encrypted blobs exist in public.user_blobs.
  -- Legacy attachments have no row here and leave storage_used_bytes untouched.
  delete from public.user_blobs
   where user_id = p_user_id
     and public_id = p_public_id
  returning size_bytes into v_size;

  if v_size is not null then
    v_used := greatest(0::bigint, v_used - v_size);
    if v_has_vault then
      update public.user_vaults
         set storage_used_bytes = v_used
       where user_id = p_user_id;
    end if;
    return query select true, v_size, v_used, v_quota;
    return;
  end if;

  return query select false, 0::bigint, v_used, v_quota;
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. PRIVILEGES & RLS ON public.user_vaults, public.user_blobs, AND QUOTA FUNCTIONS
-- ----------------------------------------------------------------------------

-- Restrict authenticated INSERT/UPDATE on public.user_vaults to vault key columns only
-- (column-level defense-in-depth alongside SECURITY INVOKER protect_vault_quota_columns()).
revoke all on table public.user_vaults from public, anon, authenticated;
grant select, delete on table public.user_vaults to authenticated;
grant insert (
  user_id,
  vault_version,
  kdf_alg,
  kdf_params,
  kdf_salt,
  wrapped_dek,
  wrap_iv,
  recovery_wrapped_dek,
  recovery_wrap_iv
) on table public.user_vaults to authenticated;
grant update (
  vault_version,
  kdf_alg,
  kdf_params,
  kdf_salt,
  wrapped_dek,
  wrap_iv,
  recovery_wrapped_dek,
  recovery_wrap_iv
) on table public.user_vaults to authenticated;
grant select, insert, update, delete on table public.user_vaults to service_role;

revoke all on table public.user_blobs from public, anon, authenticated;
grant select on table public.user_blobs to authenticated;
grant select, insert, update, delete on table public.user_blobs to service_role;

revoke all on function public.protect_vault_quota_columns() from public, anon, authenticated;
revoke all on function public.reserve_user_blob(uuid, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.finalize_user_blob(uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function public.release_user_blob(uuid, uuid) from public, anon, authenticated;
revoke all on function public.delete_user_blob(uuid, text) from public, anon, authenticated;

grant execute on function public.reserve_user_blob(uuid, uuid, text, bigint) to service_role;
grant execute on function public.finalize_user_blob(uuid, uuid, bigint) to service_role;
grant execute on function public.release_user_blob(uuid, uuid) to service_role;
grant execute on function public.delete_user_blob(uuid, text) to service_role;

alter table public.user_blobs enable row level security;

drop policy if exists "Users can view own blobs" on public.user_blobs;
create policy "Users can view own blobs"
  on public.user_blobs for select
  to authenticated
  using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 5. POST-MIGRATION PRIVILEGE ASSERTIONS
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
    and c.relname = 'user_blobs'
    and (
      a.grantee = 0
      or a.grantee::regrole::text = 'anon'
      or (
        a.grantee::regrole::text = 'authenticated'
        and (a.privilege_type <> 'SELECT' or a.is_grantable)
      )
    );

  if v_bad is not null then
    raise exception 'Phase 4 privilege verification failed on public.user_blobs: %', v_bad;
  end if;

  select string_agg(
    format('%s:%s', p.oid::regprocedure::text,
           case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end),
    ', '
  )
  into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join lateral aclexplode(p.proacl) a
  where n.nspname = 'public'
    and p.proname in (
      'protect_vault_quota_columns',
      'reserve_user_blob',
      'finalize_user_blob',
      'release_user_blob',
      'delete_user_blob'
    )
    and (
      a.grantee = 0
      or a.grantee::regrole::text in ('anon', 'authenticated')
    );

  if v_bad is not null then
    raise exception 'Phase 4 function privilege verification failed: %', v_bad;
  end if;

  -- Verify protect_vault_quota_columns() is SECURITY INVOKER (never SECURITY DEFINER)
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'protect_vault_quota_columns'
       and p.prosecdef
  ) then
    raise exception 'Phase 4 verification failed: protect_vault_quota_columns() must be SECURITY INVOKER';
  end if;

  -- Verify authenticated cannot directly INSERT/UPDATE storage quota columns on user_vaults
  if has_column_privilege('authenticated', 'public.user_vaults', 'storage_used_bytes', 'INSERT')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_used_bytes', 'UPDATE')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_quota_bytes', 'INSERT')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_quota_bytes', 'UPDATE') then
    raise exception 'Phase 4 verification failed: authenticated must not have INSERT/UPDATE privilege on user_vaults quota columns';
  end if;
end;
$$;

commit;

notify pgrst, 'reload schema';
