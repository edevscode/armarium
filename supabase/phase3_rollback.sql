-- ============================================================================
-- ARMARIUM — Phase 3 Rollback Script
-- IMPORTANT — IRREVERSIBLE BOUNDARY WARNING:
--   * While items are in encryption_version = 0 or 1, legacy plaintext `blocks`
--     is completely intact and this rollback is 100% non-destructive.
--   * If ANY item has already transitioned to encryption_version = 2 (scrubbed),
--     legacy plaintext was permanently removed and dropping `blocks_enc` would
--     destroy encrypted item contents. This script ABORTS automatically if any
--     encryption_version = 2 rows exist unless you explicitly restore from a
--     pre-migration backup first.
-- ============================================================================

begin;

do $$
declare
  v_v2_count bigint;
begin
  select count(*) into v_v2_count
  from public.items
  where encryption_version = 2;

  if v_v2_count > 0 then
    raise exception
      'Phase 3 rollback aborted: % items are in scrubbed state (encryption_version = 2). Dropping encrypted columns would permanently lose their contents. Restore from pre-migration backup instead.',
      v_v2_count;
  end if;
end;
$$;

-- Reset any v1 rows back to v0 (legacy plaintext blocks are still intact)
update public.items
   set blocks_enc = null,
       blocks_iv = null,
       encryption_version = 0
 where encryption_version = 1;

alter table public.items
  drop constraint if exists chk_items_encryption_state,
  drop constraint if exists chk_items_blocks_enc_size,
  drop constraint if exists chk_items_block_count_nonneg,
  drop column if exists block_count,
  drop column if exists blocks_iv,
  drop column if exists blocks_enc,
  drop column if exists encryption_version;

drop trigger if exists set_user_vaults_updated_at on public.user_vaults;
drop table if exists public.user_vaults;

commit;

notify pgrst, 'reload schema';
