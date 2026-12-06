-- ============================================================================
-- ARMARIUM — Phase 1 Security Hardening Migration (Database Isolation & RPC)
-- Prerequisite: Run supabase/phase1_preflight.sql FIRST and verify:
--   1. All integrity violation counts = 0
--   2. Pre-flight ACL / function / policy / nullability snapshot is saved
--   3. Existing FK names match defaults below
-- No existing user rows are modified or deleted by this migration.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 0. ENFORCEABLE PRE-CONDITIONS (ABORT IF PHASE 1 OBJECTS ALREADY EXIST)
--    Guarantees rollback cannot drop pre-existing functions or triggers and
--    confirms expected public.handle_updated_at() exists before altering it.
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
      'Phase 1 migration aborted: target objects already exist (functions: [%], triggers: [%]).',
      coalesce(v_existing_fns, 'none'),
      coalesce(v_existing_trgs, 'none');
  end if;

  if to_regprocedure('public.handle_updated_at()') is null then
    raise exception 'Phase 1 migration aborted: expected function public.handle_updated_at() does not exist.';
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. CONDITIONAL NULL SAFETY ON public.items.blocks
--    Only sets NOT NULL if the live column is currently nullable AND has 0 NULLs.
-- ----------------------------------------------------------------------------

do $$
declare
  v_nullable text;
  v_null_count bigint;
begin
  select is_nullable
    into v_nullable
    from information_schema.columns
   where table_schema = 'public'
     and table_name = 'items'
     and column_name = 'blocks';

  if v_nullable = 'YES' then
    select count(*) into v_null_count from public.items where blocks is null;
    if v_null_count > 0 then
      raise exception 'Pre-flight failure: % rows in public.items have NULL blocks; remediate before migration.', v_null_count;
    end if;
    alter table public.items alter column blocks set not null;
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. COMPOSITE UNIQUE KEYS, OWNERSHIP FOREIGN KEYS & NULL-SAFE CHECKS
-- ----------------------------------------------------------------------------

-- 2a. public.drawers composite unique key
alter table public.drawers
  drop constraint if exists uq_drawers_user_id,
  add constraint uq_drawers_user_id unique (user_id, id);

-- 2b. public.folders composite unique key, self-parent guard & composite FKs
alter table public.folders
  drop constraint if exists uq_folders_user_drawer_id,
  add constraint uq_folders_user_drawer_id unique (user_id, drawer_id, id),
  drop constraint if exists chk_folders_no_self_parent,
  add constraint chk_folders_no_self_parent check (parent_folder_id is null or parent_folder_id <> id),
  drop constraint if exists folders_drawer_id_fkey,
  drop constraint if exists folders_user_drawer_fkey,
  add constraint folders_user_drawer_fkey
    foreign key (user_id, drawer_id)
    references public.drawers(user_id, id)
    on delete cascade,
  drop constraint if exists folders_parent_folder_id_fkey,
  drop constraint if exists folders_user_drawer_parent_fkey,
  add constraint folders_user_drawer_parent_fkey
    foreign key (user_id, drawer_id, parent_folder_id)
    references public.folders(user_id, drawer_id, id)
    on delete cascade
    on update no action
    deferrable initially deferred;

-- 2c. public.items NULL-safe blocks checks & composite ownership FKs
alter table public.items
  drop constraint if exists chk_items_blocks_is_array,
  add constraint chk_items_blocks_is_array
    check (blocks is not null and jsonb_typeof(blocks) = 'array'),
  drop constraint if exists chk_items_blocks_size,
  add constraint chk_items_blocks_size
    check (blocks is not null and octet_length(blocks::text) <= 262144),
  drop constraint if exists items_drawer_id_fkey,
  drop constraint if exists items_user_drawer_fkey,
  add constraint items_user_drawer_fkey
    foreign key (user_id, drawer_id)
    references public.drawers(user_id, id)
    on delete cascade,
  drop constraint if exists items_folder_id_fkey,
  drop constraint if exists items_user_drawer_folder_fkey,
  add constraint items_user_drawer_folder_fkey
    foreign key (user_id, drawer_id, folder_id)
    references public.folders(user_id, drawer_id, id)
    on delete cascade
    on update no action
    deferrable initially deferred;

-- ----------------------------------------------------------------------------
-- 3. HARDEN handle_updated_at() WITH EXPLICIT search_path
--    Uses ALTER FUNCTION rather than CREATE OR REPLACE so any existing function
--    body, owner, or ACL is preserved intact without silently overwriting it.
-- ----------------------------------------------------------------------------

alter function public.handle_updated_at() set search_path = public;

-- ----------------------------------------------------------------------------
-- 4. STATEMENT-LEVEL PER-USER ADVISORY LOCK & FINAL-STATE GRAPH VALIDATION
--    Global Lock Order: pg_advisory_xact_lock(user) -> folders rows -> items rows
--    Valid folder depths: 0..63 (max 64 folders in any root-to-leaf chain).
-- ----------------------------------------------------------------------------

create function public.lock_folder_tree()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_uid uuid;
begin
  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'Folder hierarchy changes require READ COMMITTED or SERIALIZABLE isolation';
  end if;

  v_uid := auth.uid();
  if v_uid is not null then
    perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 1095781709));
  end if;

  return null;
end;
$$;

create function public.validate_folder_graph_after_stmt()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_up_cycle boolean := false;
  v_up_exceeds_depth boolean := false;
  v_down_cycle boolean := false;
  v_down_exceeds_depth boolean := false;
begin
  -- Pass 1: Upward cycle & ancestor-depth check from final post-statement state
  -- Reaching up_depth = 64 (64 ancestors -> 65th folder in chain) always rejects,
  -- even when that 64th ancestor is root (parent_folder_id IS NULL).
  with recursive up(start_id, user_id, curr_id, up_depth, path, is_cycle) as (
    select
      nr.id,
      nr.user_id,
      nr.parent_folder_id,
      1,
      array[nr.id, nr.parent_folder_id],
      (nr.id = nr.parent_folder_id)
    from new_rows nr
    where nr.parent_folder_id is not null

    union all

    select
      u.start_id,
      u.user_id,
      f.parent_folder_id,
      u.up_depth + 1,
      u.path || f.parent_folder_id,
      (f.parent_folder_id = any(u.path))
    from up u
    join public.folders f
      on f.id = u.curr_id and f.user_id = u.user_id
    where f.parent_folder_id is not null
      and not u.is_cycle
      and u.up_depth < 64
  )
  select
    coalesce(bool_or(is_cycle), false),
    coalesce(bool_or(up_depth >= 64), false)
  into v_up_cycle, v_up_exceeds_depth
  from up;

  if v_up_cycle then
    raise exception 'Circular folder hierarchy is not allowed';
  end if;

  if v_up_exceeds_depth then
    raise exception 'Maximum folder nesting depth (64) exceeded';
  end if;

  -- Pass 2: Downward subtree-depth check (down_depth = 0 at each modified folder;
  -- total_depth = root_depth + down_depth; reject when total_depth >= 64).
  with recursive up(start_id, user_id, curr_id, up_depth, path, is_cycle) as (
    select
      nr.id,
      nr.user_id,
      nr.parent_folder_id,
      1,
      array[nr.id, nr.parent_folder_id],
      (nr.id = nr.parent_folder_id)
    from new_rows nr
    where nr.parent_folder_id is not null

    union all

    select
      u.start_id,
      u.user_id,
      f.parent_folder_id,
      u.up_depth + 1,
      u.path || f.parent_folder_id,
      (f.parent_folder_id = any(u.path))
    from up u
    join public.folders f
      on f.id = u.curr_id and f.user_id = u.user_id
    where f.parent_folder_id is not null
      and not u.is_cycle
      and u.up_depth < 64
  ),
  starts as (
    select
      nr.id as node_id,
      nr.user_id,
      coalesce((select max(u.up_depth) from up u where u.start_id = nr.id), 0) as root_depth
    from new_rows nr
  ),
  down(node_id, user_id, root_depth, down_depth, path, is_cycle) as (
    select
      s.node_id,
      s.user_id,
      s.root_depth,
      0,
      array[s.node_id],
      false
    from starts s

    union all

    select
      c.id,
      c.user_id,
      d.root_depth,
      d.down_depth + 1,
      d.path || c.id,
      (c.id = any(d.path))
    from down d
    join public.folders c
      on c.parent_folder_id = d.node_id
     and c.user_id = d.user_id
    where not d.is_cycle
      and (d.root_depth + d.down_depth) < 64
  )
  select
    coalesce(bool_or(is_cycle), false),
    coalesce(bool_or((root_depth + down_depth) >= 64), false)
  into v_down_cycle, v_down_exceeds_depth
  from down;

  if v_down_cycle then
    raise exception 'Circular folder hierarchy is not allowed';
  end if;

  if v_down_exceeds_depth then
    raise exception 'Maximum folder nesting depth (64) exceeded';
  end if;

  return null;
end;
$$;

create trigger trg_01_lock_folder_tree
  before insert or update or delete on public.folders
  for each statement execute function public.lock_folder_tree();

create trigger trg_02_validate_folder_graph_ins
  after insert on public.folders
  referencing new table as new_rows
  for each statement execute function public.validate_folder_graph_after_stmt();

create trigger trg_02_validate_folder_graph_upd
  after update on public.folders
  referencing new table as new_rows
  for each statement execute function public.validate_folder_graph_after_stmt();

-- ----------------------------------------------------------------------------
-- 5. ATOMIC, CYCLE-SAFE CROSS-DRAWER FOLDER MOVE RPC (SECURITY INVOKER)
-- ----------------------------------------------------------------------------

create function public.move_folder_tree(
  p_root_folder_id uuid,
  p_target_drawer_id uuid,
  p_target_parent_folder_id uuid default null
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_caller_id uuid := auth.uid();
  v_has_cycle boolean := false;
  v_exceeds_depth boolean := false;
  v_max_subtree_depth integer := 0;
  v_subtree_ids uuid[];
  v_subtree_depths integer[];
  v_target_cycle boolean := false;
  v_target_exceeds_depth boolean := false;
  v_target_parent_depth integer := 0;
  v_new_root_depth integer := 0;
  v_depth integer;
  v_level_ids uuid[];
begin
  if v_caller_id is null then
    raise exception 'Authentication required';
  end if;

  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'Folder hierarchy changes require READ COMMITTED or SERIALIZABLE isolation';
  end if;

  -- Global Lock Order Step 1: per-user advisory lock BEFORE any row scan/lock
  perform pg_advisory_xact_lock(hashtextextended(v_caller_id::text, 1095781709));

  -- Collect subtree with explicit visited-path array (UNION ALL, never UNION dedup)
  with recursive tree(id, depth, path, is_cycle) as (
    select f.id, 0, array[f.id], false
    from public.folders f
    where f.id = p_root_folder_id
      and f.user_id = v_caller_id

    union all

    select f.id, t.depth + 1, t.path || f.id, (f.id = any(t.path))
    from public.folders f
    join tree t on f.parent_folder_id = t.id
    where f.user_id = v_caller_id
      and not t.is_cycle
      and t.depth < 64
  )
  select
    coalesce(bool_or(is_cycle), false),
    coalesce(bool_or(depth >= 64), false),
    max(depth),
    array_agg(id order by depth, id),
    array_agg(depth order by depth, id)
  into
    v_has_cycle,
    v_exceeds_depth,
    v_max_subtree_depth,
    v_subtree_ids,
    v_subtree_depths
  from tree;

  if v_subtree_ids is null or array_length(v_subtree_ids, 1) = 0 then
    raise exception 'Folder not found';
  end if;

  if v_has_cycle then
    raise exception 'Malformed circular folder hierarchy detected';
  end if;

  if v_exceeds_depth then
    raise exception 'Maximum folder nesting depth (64) exceeded';
  end if;

  if not exists (
    select 1 from public.drawers d
    where d.id = p_target_drawer_id and d.user_id = v_caller_id
  ) then
    raise exception 'Target drawer not found';
  end if;

  if p_target_parent_folder_id is not null then
    if not exists (
      select 1 from public.folders p
      where p.id = p_target_parent_folder_id
        and p.user_id = v_caller_id
        and p.drawer_id = p_target_drawer_id
    ) then
      raise exception 'Target parent folder not found in target drawer';
    end if;

    if p_target_parent_folder_id = any(v_subtree_ids) then
      raise exception 'Cannot move folder inside itself or its descendants';
    end if;

    with recursive target_anc(curr_id, target_depth, path, is_cycle) as (
      select p.id, 0, array[p.id], false
      from public.folders p
      where p.id = p_target_parent_folder_id
        and p.user_id = v_caller_id

      union all

      select f.parent_folder_id, ta.target_depth + 1, ta.path || f.parent_folder_id, (f.parent_folder_id = any(ta.path))
      from target_anc ta
      join public.folders f
        on f.id = ta.curr_id and f.user_id = v_caller_id
      where f.parent_folder_id is not null
        and not ta.is_cycle
        and ta.target_depth < 64
    )
    select
      coalesce(bool_or(is_cycle), false),
      coalesce(bool_or(target_depth >= 64), false),
      coalesce(max(target_depth), 0)
    into v_target_cycle, v_target_exceeds_depth, v_target_parent_depth
    from target_anc;

    if v_target_cycle then
      raise exception 'Malformed circular folder hierarchy detected';
    end if;

    if v_target_exceeds_depth then
      raise exception 'Maximum folder nesting depth (64) exceeded';
    end if;

    v_new_root_depth := v_target_parent_depth + 1;
  else
    v_new_root_depth := 0;
  end if;

  if (v_new_root_depth + coalesce(v_max_subtree_depth, 0)) >= 64 then
    raise exception 'Maximum folder nesting depth (64) exceeded';
  end if;

  -- Global Lock Order Step 2: deterministic ascending-ID row pre-locks
  perform 1
  from public.folders
  where id = any(v_subtree_ids)
    and user_id = v_caller_id
  order by id
  for update;

  perform 1
  from public.items
  where folder_id = any(v_subtree_ids)
    and user_id = v_caller_id
  order by id
  for update;

  -- Top-down atomic updates (root -> descendants by depth -> items)
  update public.folders
     set drawer_id = p_target_drawer_id,
         parent_folder_id = p_target_parent_folder_id
   where id = p_root_folder_id
     and user_id = v_caller_id;

  for v_depth in 1..coalesce(v_max_subtree_depth, 0) loop
    select array_agg(t.id order by t.id)
      into v_level_ids
      from unnest(v_subtree_ids, v_subtree_depths) as t(id, depth)
     where t.depth = v_depth;

    if v_level_ids is not null then
      update public.folders
         set drawer_id = p_target_drawer_id
       where id = any(v_level_ids)
         and user_id = v_caller_id;
    end if;
  end loop;

  update public.items
     set drawer_id = p_target_drawer_id
   where folder_id = any(v_subtree_ids)
     and user_id = v_caller_id;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. HARDENED TABLE/FUNCTION PRIVILEGES & OWNERSHIP-VERIFIED RLS POLICIES
-- ----------------------------------------------------------------------------

revoke all on table public.drawers, public.folders, public.items from public, anon, authenticated;
grant select, insert, update, delete on table public.drawers, public.folders, public.items to authenticated;

revoke all on function public.lock_folder_tree() from public, anon;
revoke all on function public.validate_folder_graph_after_stmt() from public, anon;
revoke all on function public.move_folder_tree(uuid, uuid, uuid) from public, anon;
grant execute on function public.move_folder_tree(uuid, uuid, uuid) to authenticated;

-- Verify post-migration privileges:
--   * anon and PUBLIC have 0 table privileges
--   * authenticated holds ONLY SELECT, INSERT, UPDATE, DELETE (no TRUNCATE/REFERENCES/TRIGGER/grantable)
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
    and c.relname in ('drawers', 'folders', 'items')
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
    raise exception 'Post-migration privilege verification failed; unexpected privileges remain: %', v_bad;
  end if;
end;
$$;

-- Folders INSERT policy:
--   Checks auth.uid() = user_id and drawer ownership in RLS, while relying on
--   deferred composite FK folders_user_drawer_parent_fkey (user_id, drawer_id, parent_folder_id)
--   for parent ownership + same-drawer enforcement. Omitting a self-table EXISTS subquery
--   here permits valid multi-row parent+child INSERTs in a single statement as authenticated,
--   while composite FK rejects cross-user and non-existent parent UUIDs identically (23503).
drop policy if exists "Users can insert own folders" on public.folders;
create policy "Users can insert own folders"
  on public.folders for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.drawers d
      where d.id = drawer_id and d.user_id = auth.uid()
    )
  );

drop policy if exists "Users can update own folders" on public.folders;
create policy "Users can update own folders"
  on public.folders for update
  to authenticated
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.drawers d
      where d.id = drawer_id and d.user_id = auth.uid()
    )
    and (
      parent_folder_id is null
      or exists (
        select 1 from public.folders p
        where p.id = parent_folder_id and p.user_id = auth.uid()
      )
    )
  );

-- Items INSERT / UPDATE policies (close cross-tenant UUID existence oracle)
drop policy if exists "Users can insert own items" on public.items;
create policy "Users can insert own items"
  on public.items for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.drawers d
      where d.id = drawer_id and d.user_id = auth.uid()
    )
    and (
      folder_id is null
      or exists (
        select 1 from public.folders f
        where f.id = folder_id and f.user_id = auth.uid()
      )
    )
  );

drop policy if exists "Users can update own items" on public.items;
create policy "Users can update own items"
  on public.items for update
  to authenticated
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.drawers d
      where d.id = drawer_id and d.user_id = auth.uid()
    )
    and (
      folder_id is null
      or exists (
        select 1 from public.folders f
        where f.id = folder_id and f.user_id = auth.uid()
      )
    )
  );

commit;

notify pgrst, 'reload schema';
