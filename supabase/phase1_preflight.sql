-- ============================================================================
-- ARMARIUM — Phase 1 Pre-Flight Snapshot & Data-Integrity Check (READ-ONLY)
-- Run in Supabase Dashboard -> SQL Editor BEFORE supabase/phase1_migration.sql.
-- Save the full query results verbatim; they are required for exact rollback
-- parity and to confirm zero data violations before adding constraints.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. DATA INTEGRITY CHECKS (ALL VIOLATION COUNTS MUST BE 0 BEFORE MIGRATION)
-- ----------------------------------------------------------------------------

-- 1a. Folders whose drawer_id does not belong to the same user_id
select 'folders_invalid_drawer_owner' as check_name, count(*) as violation_count
from public.folders f
left join public.drawers d on d.id = f.drawer_id and d.user_id = f.user_id
where d.id is null

union all

-- 1b. Folders referencing themselves as parent_folder_id
select 'folders_self_parent', count(*)
from public.folders
where parent_folder_id is not null and parent_folder_id = id

union all

-- 1c. Folders whose parent_folder_id does not match same (user_id, drawer_id)
select 'folders_invalid_parent_drawer_or_owner', count(*)
from public.folders f
left join public.folders p
  on p.id = f.parent_folder_id
 and p.user_id = f.user_id
 and p.drawer_id = f.drawer_id
where f.parent_folder_id is not null
  and p.id is null

union all

-- 1d. Existing cycles or depth >= 64 (65+ folders in a chain) in public.folders
select 'folders_cycles_or_depth_overflow', (
  with recursive walk(start_id, user_id, curr_id, up_depth, path, is_cycle) as (
    select f.id, f.user_id, f.parent_folder_id, 1,
           array[f.id, f.parent_folder_id],
           (f.id = f.parent_folder_id)
    from public.folders f
    where f.parent_folder_id is not null

    union all

    select w.start_id, w.user_id, p.parent_folder_id, w.up_depth + 1,
           w.path || p.parent_folder_id,
           (p.parent_folder_id = any(w.path))
    from walk w
    join public.folders p on p.id = w.curr_id and p.user_id = w.user_id
    where p.parent_folder_id is not null
      and not w.is_cycle
      and w.up_depth < 64
  )
  select count(distinct start_id)
  from walk
  where is_cycle or up_depth >= 64
)

union all

-- 1e. Items whose drawer_id does not belong to the same user_id
select 'items_invalid_drawer_owner', count(*)
from public.items i
left join public.drawers d on d.id = i.drawer_id and d.user_id = i.user_id
where d.id is null

union all

-- 1f. Items whose non-null folder_id does not match same (user_id, drawer_id)
select 'items_invalid_folder_drawer_or_owner', count(*)
from public.items i
left join public.folders f
  on f.id = i.folder_id
 and f.user_id = i.user_id
 and f.drawer_id = i.drawer_id
where i.folder_id is not null
  and f.id is null

union all

-- 1g. Items with NULL blocks or non-array blocks JSONB
select 'items_null_or_non_array_blocks', count(*)
from public.items
where blocks is null or jsonb_typeof(blocks) <> 'array'

union all

-- 1h. Items exceeding proposed 256 KB blocks payload cap
select 'items_blocks_exceeds_256kb', count(*)
from public.items
where blocks is not null and octet_length(blocks::text) > 262144

union all

-- 1i. Pre-existing Phase 1 functions that would collide (rollback drops these; must be 0)
select 'phase1_preexisting_functions', count(*)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (
    (p.proname = 'lock_folder_tree' and pg_get_function_identity_arguments(p.oid) = '')
    or (p.proname = 'validate_folder_graph_after_stmt' and pg_get_function_identity_arguments(p.oid) = '')
    or (p.proname = 'move_folder_tree' and pg_get_function_identity_arguments(p.oid) = 'p_root_folder_id uuid, p_target_drawer_id uuid, p_target_parent_folder_id uuid')
    or (p.proname = 'move_folder_tree' and oidvectortypes(p.proargtypes) = 'uuid, uuid, uuid')
  )

union all

-- 1j. Pre-existing Phase 1 triggers on public.folders that would collide (must be 0)
select 'phase1_preexisting_triggers', count(*)
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname = 'folders'
  and not t.tgisinternal
  and t.tgname in (
    'trg_01_lock_folder_tree',
    'trg_02_validate_folder_graph_ins',
    'trg_02_validate_folder_graph_upd'
  );

-- ----------------------------------------------------------------------------
-- 2. ITEMS.BLOCKS NULLABILITY & PAYLOAD STATS
-- ----------------------------------------------------------------------------

select
  c.column_name,
  c.is_nullable,
  c.column_default,
  (select count(*) from public.items where blocks is null) as null_blocks_count,
  (select coalesce(max(octet_length(blocks::text)), 0) from public.items) as max_blocks_bytes
from information_schema.columns c
where c.table_schema = 'public'
  and c.table_name = 'items'
  and c.column_name = 'blocks';

-- ----------------------------------------------------------------------------
-- 3. EXACT CATALOG ACL SNAPSHOT (PRESERVE FOR LITERAL ROLLBACK PARITY)
-- ----------------------------------------------------------------------------

-- 3a. Schema public ACL
select
  n.nspname,
  n.nspowner::regrole::text as owner,
  n.nspacl is null as acl_is_null,
  n.nspacl::text as raw_nspacl,
  (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'grantor', a.grantor::regrole::text,
        'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
        'privilege', a.privilege_type,
        'grantable', a.is_grantable
      ) order by a.grantee, a.grantor, a.privilege_type
    ), '[]'::jsonb)
    from aclexplode(n.nspacl) a
  ) as exploded_acl
from pg_namespace n
where n.nspname = 'public';

-- 3b. Table ACLs (drawers, folders, items)
select
  c.relname,
  c.relowner::regrole::text as owner,
  c.relacl is null as acl_is_null,
  c.relacl::text as raw_relacl,
  (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'grantor', a.grantor::regrole::text,
        'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
        'privilege', a.privilege_type,
        'grantable', a.is_grantable
      ) order by a.grantee, a.grantor, a.privilege_type
    ), '[]'::jsonb)
    from aclexplode(c.relacl) a
  ) as exploded_acl
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('drawers', 'folders', 'items')
order by c.relname;

-- 3c. Existing function definitions & ACLs
select
  p.proname,
  pg_get_function_identity_arguments(p.oid) as args,
  p.proowner::regrole::text as owner,
  p.proacl is null as acl_is_null,
  p.proacl::text as raw_proacl,
  (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'grantor', a.grantor::regrole::text,
        'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
        'privilege', a.privilege_type,
        'grantable', a.is_grantable
      ) order by a.grantee, a.grantor, a.privilege_type
    ), '[]'::jsonb)
    from aclexplode(p.proacl) a
  ) as exploded_acl,
  pg_get_functiondef(p.oid) as exact_def
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('handle_updated_at', 'seed_armarium_drawers_for_new_user')
order by p.proname;

-- ----------------------------------------------------------------------------
-- 3d. COPY-PASTEABLE PHASE 1 ROLLBACK SNAPSHOT JSONB
--     Save this single JSON value verbatim; paste it into phase1_rollback.sql
--     if rollback is ever required to restore and verify literal ACL parity.
-- ----------------------------------------------------------------------------

select jsonb_pretty(
  jsonb_build_object(
    'items_blocks_is_nullable', (
      select c.is_nullable
      from information_schema.columns c
      where c.table_schema = 'public'
        and c.table_name = 'items'
        and c.column_name = 'blocks'
    ),
    'schema_public', (
      select jsonb_build_object(
        'owner', n.nspowner::regrole::text,
        'acl_is_null', n.nspacl is null,
        'raw_nspacl', n.nspacl::text,
        'exploded_acl', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'ord', a.ord,
              'grantor', a.grantor::regrole::text,
              'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
              'privilege', a.privilege_type,
              'grantable', a.is_grantable
            ) order by a.ord
          )
          from aclexplode(n.nspacl) with ordinality as a(grantor, grantee, privilege_type, is_grantable, ord)
        ), '[]'::jsonb)
      )
      from pg_namespace n
      where n.nspname = 'public'
    ),
    'tables', (
      select jsonb_agg(
        jsonb_build_object(
          'relname', c.relname,
          'owner', c.relowner::regrole::text,
          'acl_is_null', c.relacl is null,
          'raw_relacl', c.relacl::text,
          'exploded_acl', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'ord', a.ord,
                'grantor', a.grantor::regrole::text,
                'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
                'privilege', a.privilege_type,
                'grantable', a.is_grantable
              ) order by a.ord
            )
            from aclexplode(c.relacl) with ordinality as a(grantor, grantee, privilege_type, is_grantable, ord)
          ), '[]'::jsonb)
        ) order by c.relname
      )
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in ('drawers', 'folders', 'items')
    ),
    'functions', (
      select jsonb_agg(
        jsonb_build_object(
          'proname', p.proname,
          'args', pg_get_function_identity_arguments(p.oid),
          'owner', p.proowner::regrole::text,
          'acl_is_null', p.proacl is null,
          'raw_proacl', p.proacl::text,
          'exact_def', pg_get_functiondef(p.oid)
        ) order by p.proname
      )
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('handle_updated_at', 'seed_armarium_drawers_for_new_user')
    )
  )
) as phase1_rollback_snapshot_json;

-- ----------------------------------------------------------------------------
-- 4. EXISTING CONSTRAINTS, RLS POLICIES & TRIGGERS SNAPSHOT
-- ----------------------------------------------------------------------------

select
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  pg_get_constraintdef(con.oid) as constraint_def
from information_schema.table_constraints tc
join pg_namespace n on n.nspname = tc.table_schema
join pg_class cl on cl.relnamespace = n.oid and cl.relname = tc.table_name
join pg_constraint con on con.conrelid = cl.oid and con.conname = tc.constraint_name
where tc.table_schema = 'public'
  and tc.table_name in ('drawers', 'folders', 'items')
order by tc.table_name, tc.constraint_type, tc.constraint_name;

select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('drawers', 'folders', 'items')
order by tablename, policyname;

select event_object_table, trigger_name, action_timing, event_manipulation, action_orientation, action_statement
from information_schema.triggers
where trigger_schema = 'public'
  and event_object_table in ('drawers', 'folders', 'items')
order by event_object_table, trigger_name;

-- ----------------------------------------------------------------------------
-- 5. ENFORCEABLE PRE-FLIGHT ABORT GUARD FOR PRE-EXISTING PHASE 1 OBJECTS
--    Aborts loudly if any Phase 1 function or trigger name already exists so
--    Phase 1 rollback cannot drop pre-existing objects.
-- ----------------------------------------------------------------------------

do $$
declare
  v_existing_fns text;
  v_existing_trgs text;
begin
  select string_agg(format('public.%I(%s)', p.proname, oidvectortypes(p.proargtypes)), ', ')
    into v_existing_fns
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and (
       (p.proname = 'lock_folder_tree' and oidvectortypes(p.proargtypes) = '')
       or (p.proname = 'validate_folder_graph_after_stmt' and oidvectortypes(p.proargtypes) = '')
       or (p.proname = 'move_folder_tree' and oidvectortypes(p.proargtypes) = 'uuid, uuid, uuid')
     );

  select string_agg(format('public.folders.%I', t.tgname), ', ')
    into v_existing_trgs
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
     and c.relname = 'folders'
     and not t.tgisinternal
     and t.tgname in (
       'trg_01_lock_folder_tree',
       'trg_02_validate_folder_graph_ins',
       'trg_02_validate_folder_graph_upd'
     );

  if v_existing_fns is not null or v_existing_trgs is not null then
    raise exception
      'Pre-flight aborted: Phase 1 target objects already exist (functions: [%], triggers: [%]). Phase 1 expects these objects to be new; inspect before migrating.',
      coalesce(v_existing_fns, 'none'),
      coalesce(v_existing_trgs, 'none');
  end if;
end;
$$;
