-- ============================================================================
-- ARMARIUM — Phase 4 Rollback
-- Safety guard: aborts automatically if any active encrypted blobs exist in
-- public.user_blobs so rollback cannot silently drop quota tracking or orphan
-- encrypted Cloudinary blobs.
-- ============================================================================

begin;

do $$
declare
  v_active_count bigint := 0;
begin
  if to_regclass('public.user_blobs') is not null then
    select count(*) into v_active_count
      from public.user_blobs
     where status = 'active';
  end if;

  if v_active_count > 0 then
    raise exception
      'Phase 4 rollback aborted: % active encrypted blob(s) exist in public.user_blobs. Remove or reconcile those blobs before rolling back.',
      v_active_count;
  end if;
end;
$$;

drop trigger if exists trg_protect_vault_quota_columns on public.user_vaults;
drop function if exists public.protect_vault_quota_columns();

drop function if exists public.reserve_user_blob(uuid, uuid, text, bigint);
drop function if exists public.finalize_user_blob(uuid, uuid, bigint);
drop function if exists public.release_user_blob(uuid, uuid);
drop function if exists public.delete_user_blob(uuid, text);

drop table if exists public.user_blobs;

alter table public.user_vaults
  drop constraint if exists chk_user_vaults_storage_used_nonneg,
  drop constraint if exists chk_user_vaults_storage_quota_pos,
  drop column if exists storage_used_bytes,
  drop column if exists storage_quota_bytes;

commit;

notify pgrst, 'reload schema';
