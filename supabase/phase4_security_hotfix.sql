-- ============================================================================
-- ARMARIUM — Pre-Deployment Security Audit Hotfix (H-1 & M-1 DB Hardening)
-- Safe & idempotent to run on databases where Phase 4 migration is already applied.
--
-- Fixes:
--   1. H-1: Switches public.protect_vault_quota_columns() from SECURITY DEFINER
--      to SECURITY INVOKER with an explicit role allowlist so direct authenticated/anon
--      INSERT/UPDATE attempts on quota columns are actually blocked.
--   2. H-1 Defense-in-Depth: Replaces table-level INSERT/UPDATE grants on
--      public.user_vaults with column-level grants excluding storage_used_bytes
--      and storage_quota_bytes (and created_at/updated_at).
--   3. M-1: Reclaims abandoned >15-minute 'pending' rows atomically inside
--      public.reserve_user_blob() and enforces status = 'pending' + quota ceiling
--      inside public.finalize_user_blob().
--   4. Parity: Revokes PUBLIC/anon/authenticated EXECUTE on
--      public.seed_armarium_drawers_for_new_user() if present.
-- ============================================================================

begin;

-- 1. Fix protect_vault_quota_columns() execution identity (SECURITY INVOKER)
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

revoke all on function public.protect_vault_quota_columns() from public, anon, authenticated;

-- 2. Column-level INSERT/UPDATE grants on public.user_vaults (exclude quota columns)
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

-- 3. Harden reserve_user_blob() with atomic stale-'pending' cleanup (> 15 minutes)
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

-- 4. Harden finalize_user_blob() to require pending state and enforce quota ceiling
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

revoke all on function public.reserve_user_blob(uuid, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.finalize_user_blob(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.reserve_user_blob(uuid, uuid, text, bigint) to service_role;
grant execute on function public.finalize_user_blob(uuid, uuid, bigint) to service_role;

do $$
begin
  if to_regprocedure('public.seed_armarium_drawers_for_new_user()') is not null then
    revoke all on function public.seed_armarium_drawers_for_new_user() from public, anon, authenticated;
  end if;
end;
$$;

-- 5. Post-hotfix assertions
do $$
begin
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'protect_vault_quota_columns'
       and p.prosecdef
  ) then
    raise exception 'Hotfix verification failed: protect_vault_quota_columns() must be SECURITY INVOKER';
  end if;

  if has_column_privilege('authenticated', 'public.user_vaults', 'storage_used_bytes', 'INSERT')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_used_bytes', 'UPDATE')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_quota_bytes', 'INSERT')
     or has_column_privilege('authenticated', 'public.user_vaults', 'storage_quota_bytes', 'UPDATE') then
    raise exception 'Hotfix verification failed: authenticated still holds INSERT/UPDATE on user_vaults quota columns';
  end if;

  if not has_column_privilege('authenticated', 'public.user_vaults', 'wrapped_dek', 'INSERT')
     or not has_column_privilege('authenticated', 'public.user_vaults', 'wrapped_dek', 'UPDATE')
     or not has_table_privilege('authenticated', 'public.user_vaults', 'SELECT')
     or not has_table_privilege('authenticated', 'public.user_vaults', 'DELETE') then
    raise exception 'Hotfix verification failed: required vault key privileges for authenticated are missing';
  end if;
end;
$$;

commit;

notify pgrst, 'reload schema';
