-- ============================================================================
-- ARMARIUM — Phase 1 Exact Inverse Rollback Script (Snapshot-Driven)
-- Run ONLY if rolling back supabase/phase1_migration.sql.
--
-- Required before running:
--   Paste the verbatim JSON output from supabase/phase1_preflight.sql
--   Section 3d (phase1_rollback_snapshot_json) into Step 4 below.
--
-- This script will ABORT & ROLL BACK automatically if:
--   * The snapshot placeholder is not replaced
--   * Captured exact_def for public.handle_updated_at() is missing or invalid
--   * Original schema or table ACL was SQL NULL and has since been materialized
--   * Any required original grantor cannot be impersonated by the current role
--   * Post-rollback literal parity fails for raw ACLs, exploded ACLs, function
--     definitions, function ACLs, or items.blocks nullability
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. DROP PHASE 1 TRIGGERS & FUNCTIONS (REVOKING EXECUTE FIRST)
-- ----------------------------------------------------------------------------

drop trigger if exists trg_01_lock_folder_tree on public.folders;
drop trigger if exists trg_02_validate_folder_graph_ins on public.folders;
drop trigger if exists trg_02_validate_folder_graph_upd on public.folders;

revoke all on function public.move_folder_tree(uuid, uuid, uuid) from authenticated, anon, public;
drop function if exists public.move_folder_tree(uuid, uuid, uuid);
drop function if exists public.validate_folder_graph_after_stmt();
drop function if exists public.lock_folder_tree();

-- ----------------------------------------------------------------------------
-- 2. RESTORE ORIGINAL SINGLE-COLUMN FOREIGN KEYS & DROP PHASE 1 CONSTRAINTS
-- ----------------------------------------------------------------------------

alter table public.items
  drop constraint if exists items_user_drawer_folder_fkey,
  drop constraint if exists items_user_drawer_fkey,
  drop constraint if exists chk_items_blocks_size,
  drop constraint if exists chk_items_blocks_is_array,
  add constraint items_drawer_id_fkey
    foreign key (drawer_id) references public.drawers(id) on delete cascade,
  add constraint items_folder_id_fkey
    foreign key (folder_id) references public.folders(id) on delete cascade;

alter table public.folders
  drop constraint if exists folders_user_drawer_parent_fkey,
  drop constraint if exists folders_user_drawer_fkey,
  drop constraint if exists chk_folders_no_self_parent,
  drop constraint if exists uq_folders_user_drawer_id,
  add constraint folders_drawer_id_fkey
    foreign key (drawer_id) references public.drawers(id) on delete cascade,
  add constraint folders_parent_folder_id_fkey
    foreign key (parent_folder_id) references public.folders(id) on delete cascade;

alter table public.drawers
  drop constraint if exists uq_drawers_user_id;

-- ----------------------------------------------------------------------------
-- 3. RESTORE ORIGINAL RLS POLICIES ON folders & items
-- ----------------------------------------------------------------------------

drop policy if exists "Users can insert own folders" on public.folders;
create policy "Users can insert own folders"
  on public.folders for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own folders" on public.folders;
create policy "Users can update own folders"
  on public.folders for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can insert own items" on public.items;
create policy "Users can insert own items"
  on public.items for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own items" on public.items;
create policy "Users can update own items"
  on public.items for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 4. SNAPSHOT-DRIVEN RESTORATION (handle_updated_at, blocks NULLABILITY,
--    schema public ACL, table ACLs) + MANDATORY LITERAL PARITY VERIFICATION
--    Replace the placeholder JSON below with the exact output of
--    phase1_preflight.sql Section 3d (phase1_rollback_snapshot_json).
-- ----------------------------------------------------------------------------

do $$
declare
  -- PASTE EXACT phase1_rollback_snapshot_json HERE:
  v_snapshot_raw text := $json$__PASTE_PHASE1_ROLLBACK_SNAPSHOT_JSON_HERE__$json$;

  v_snapshot jsonb;
  v_schema jsonb;
  v_schema_owner text;
  v_tbl jsonb;
  v_entry jsonb;
  v_fn jsonb;
  v_relname text;
  v_owner text;
  v_grantor text;
  v_grantee text;
  v_priv text;
  v_grantable boolean;
  v_exact_def text;
  v_live_def text;
  v_session_role text := current_user;

  v_live_nullable text;
  v_live_acl_is_null boolean;
  v_live_raw_acl text;
  v_live_exploded jsonb;
  v_exp_exploded_canon jsonb;
  v_live_exploded_canon jsonb;
  v_revoke_rec record;
begin
  if v_snapshot_raw like '%__PASTE_PHASE1_ROLLBACK_SNAPSHOT_JSON_HERE__%' then
    raise exception 'Rollback aborted: paste the saved phase1_rollback_snapshot_json from phase1_preflight.sql into Step 4 first.';
  end if;

  v_snapshot := v_snapshot_raw::jsonb;

  -- 4a. Restore original public.handle_updated_at() from captured pre-flight exact_def
  select f ->> 'exact_def'
    into v_exact_def
    from jsonb_array_elements(v_snapshot -> 'functions') f
   where f ->> 'proname' = 'handle_updated_at'
     and coalesce(f ->> 'args', '') = '';

  if v_exact_def is null or btrim(v_exact_def) = '' then
    raise exception 'Rollback aborted: snapshot is missing exact_def for public.handle_updated_at().';
  end if;

  if v_exact_def !~* '^\s*CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.handle_updated_at\(\)' then
    raise exception 'Rollback aborted: captured exact_def for public.handle_updated_at() failed signature guard.';
  end if;

  execute v_exact_def;

  -- 4b. Restore original public.items.blocks nullability conditionally from snapshot
  if (v_snapshot ->> 'items_blocks_is_nullable') = 'YES' then
    execute 'alter table public.items alter column blocks drop not null';
  end if;

  -- 4c. Snapshot-driven restoration of schema public ACL (preserving grantors, grantees,
  --     privileges, grant options, aclitem[] order, and NULL-vs-explicit distinction)
  v_schema := v_snapshot -> 'schema_public';
  v_schema_owner := v_schema ->> 'owner';

  if v_schema is null or v_schema_owner is null then
    raise exception 'Rollback aborted: snapshot is missing schema_public owner/ACL metadata.';
  end if;

  select n.nspacl is null, n.nspacl::text
    into v_live_acl_is_null, v_live_raw_acl
    from pg_namespace n
   where n.nspname = 'public';

  -- Only mutate schema public ACL if live ACL differs from pre-flight snapshot
  if v_live_acl_is_null is distinct from ((v_schema ->> 'acl_is_null')::boolean)
     or v_live_raw_acl is distinct from (v_schema ->> 'raw_nspacl') then

    if (v_schema ->> 'acl_is_null')::boolean then
      raise exception
        'Schema public had nspacl = NULL before Phase 1 but is now explicit (%). Standard DDL cannot revert an explicit schema ACL back to SQL NULL; restore from backup for literal NULL ACL parity.',
        v_live_raw_acl;
    end if;

    -- Verify no missing non-owner schema grant requires a non-impersonable grantor
    for v_entry in
      select value
      from jsonb_array_elements(v_schema -> 'exploded_acl')
      where (value ->> 'grantee') <> v_schema_owner
    loop
      v_grantor := v_entry ->> 'grantor';
      v_grantee := v_entry ->> 'grantee';
      v_priv := upper(v_entry ->> 'privilege');
      v_grantable := coalesce((v_entry ->> 'grantable')::boolean, false);

      if v_grantor <> v_session_role and not pg_has_role(v_session_role, v_grantor, 'MEMBER') then
        if not exists (
          select 1
          from pg_namespace n
          cross join lateral aclexplode(n.nspacl) a
          where n.nspname = 'public'
            and a.grantor::regrole::text = v_grantor
            and (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) = v_grantee
            and a.privilege_type = v_priv
            and a.is_grantable = v_grantable
        ) then
          raise exception
            'Rollback aborted on schema public: missing grant (% on % by grantor "%") cannot be replayed because current role "%" cannot impersonate "%".',
            v_priv, v_grantee, v_grantor, v_session_role, v_grantor;
        end if;
      end if;
    end loop;

    -- Verify no extra live non-owner schema grant belongs to a non-impersonable grantor
    for v_revoke_rec in
      select distinct
        a.grantor::regrole::text as live_grantor,
        case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as live_grantee,
        a.privilege_type as live_priv,
        a.is_grantable as live_grantable
      from pg_namespace n
      cross join lateral aclexplode(n.nspacl) a
      where n.nspname = 'public'
        and (a.grantee = 0 or a.grantee::regrole::text <> v_schema_owner)
        and a.grantor::regrole::text <> v_session_role
        and not pg_has_role(v_session_role, a.grantor::regrole::text, 'MEMBER')
    loop
      if not exists (
        select 1
        from jsonb_array_elements(v_schema -> 'exploded_acl') e
        where e ->> 'grantor' = v_revoke_rec.live_grantor
          and e ->> 'grantee' = v_revoke_rec.live_grantee
          and upper(e ->> 'privilege') = v_revoke_rec.live_priv
          and coalesce((e ->> 'grantable')::boolean, false) = v_revoke_rec.live_grantable
      ) then
        raise exception
          'Rollback aborted on schema public: unexpected live grant (% on % by grantor "%") cannot be revoked because current role "%" cannot impersonate "%".',
          v_revoke_rec.live_priv, v_revoke_rec.live_grantee, v_revoke_rec.live_grantor,
          v_session_role, v_revoke_rec.live_grantor;
      end if;
    end loop;

    -- Revoke all currently held impersonable non-owner schema grants
    for v_revoke_rec in
      select distinct
        a.grantor::regrole::text as live_grantor,
        case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as live_grantee
      from pg_namespace n
      cross join lateral aclexplode(n.nspacl) a
      where n.nspname = 'public'
        and (a.grantee = 0 or a.grantee::regrole::text <> v_schema_owner)
        and (
          a.grantor::regrole::text = v_session_role
          or pg_has_role(v_session_role, a.grantor::regrole::text, 'MEMBER')
        )
    loop
      if v_revoke_rec.live_grantor <> v_session_role then
        execute format('set local role %I', v_revoke_rec.live_grantor);
      end if;

      execute format(
        'revoke all on schema public from %s',
        case when v_revoke_rec.live_grantee = 'PUBLIC' then 'PUBLIC' else format('%I', v_revoke_rec.live_grantee) end
      );

      execute 'reset role';
    end loop;

    -- Replay every impersonable non-owner schema grant in exact pre-flight ordinality order
    for v_entry in
      select value
      from jsonb_array_elements(v_schema -> 'exploded_acl')
      order by (value ->> 'ord')::integer asc
    loop
      v_grantor := v_entry ->> 'grantor';
      v_grantee := v_entry ->> 'grantee';
      v_priv := upper(v_entry ->> 'privilege');
      v_grantable := coalesce((v_entry ->> 'grantable')::boolean, false);

      if v_grantee = v_schema_owner and v_grantor = v_schema_owner then
        continue;
      end if;
      if v_grantor <> v_session_role and not pg_has_role(v_session_role, v_grantor, 'MEMBER') then
        continue;
      end if;

      if v_priv not in ('USAGE', 'CREATE') then
        raise exception 'Unsupported schema privilege in snapshot: %', v_priv;
      end if;

      if v_grantor <> v_session_role then
        execute format('set local role %I', v_grantor);
      end if;

      execute format(
        'grant %s on schema public to %s%s',
        v_priv,
        case when v_grantee = 'PUBLIC' then 'PUBLIC' else format('%I', v_grantee) end,
        case when v_grantable then ' with grant option' else '' end
      );

      execute 'reset role';
    end loop;
  end if;

  -- 4d. Restore exact table ACLs from pre-flight snapshot (preserving grantors, grantees,
  --     privileges, grantable flags, and original aclitem[] order)
  for v_tbl in
    select value from jsonb_array_elements(v_snapshot -> 'tables')
  loop
    v_relname := v_tbl ->> 'relname';
    v_owner := v_tbl ->> 'owner';

    if v_relname not in ('drawers', 'folders', 'items') then
      raise exception 'Unexpected table in snapshot: %', v_relname;
    end if;

    if (v_tbl ->> 'acl_is_null')::boolean then
      raise exception
        'Table public.% had relacl = NULL before Phase 1. Standard DDL cannot revert an explicit ACL back to SQL NULL; restore from pre-migration backup for literal NULL ACL parity.',
        v_relname;
    end if;

    -- Verify no MISSING non-owner snapshot grant requires a non-impersonable grantor
    for v_entry in
      select value
      from jsonb_array_elements(v_tbl -> 'exploded_acl')
      where (value ->> 'grantee') <> v_owner
    loop
      v_grantor := v_entry ->> 'grantor';
      v_grantee := v_entry ->> 'grantee';
      v_priv := upper(v_entry ->> 'privilege');
      v_grantable := coalesce((v_entry ->> 'grantable')::boolean, false);

      if v_grantor <> v_session_role and not pg_has_role(v_session_role, v_grantor, 'MEMBER') then
        if not exists (
          select 1
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          cross join lateral aclexplode(c.relacl) a
          where n.nspname = 'public'
            and c.relname = v_relname
            and a.grantor::regrole::text = v_grantor
            and (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) = v_grantee
            and a.privilege_type = v_priv
            and a.is_grantable = v_grantable
        ) then
          raise exception
            'Rollback aborted on public.%: missing grant (% on % by grantor "%") cannot be replayed because current role "%" cannot impersonate "%".',
            v_relname, v_priv, v_grantee, v_grantor, v_session_role, v_grantor;
        end if;
      end if;
    end loop;

    -- Revoke all currently held non-owner grants belonging to impersonable grantors
    for v_revoke_rec in
      select distinct
        a.grantor::regrole::text as live_grantor,
        case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as live_grantee
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      where n.nspname = 'public'
        and c.relname = v_relname
        and (a.grantee = 0 or a.grantee::regrole::text <> v_owner)
        and (
          a.grantor::regrole::text = v_session_role
          or pg_has_role(v_session_role, a.grantor::regrole::text, 'MEMBER')
        )
    loop
      if v_revoke_rec.live_grantor <> v_session_role then
        execute format('set local role %I', v_revoke_rec.live_grantor);
      end if;

      execute format(
        'revoke all on table public.%I from %s',
        v_relname,
        case when v_revoke_rec.live_grantee = 'PUBLIC' then 'PUBLIC' else format('%I', v_revoke_rec.live_grantee) end
      );

      execute 'reset role';
    end loop;

    -- Replay every impersonable non-owner grant in exact pre-flight ordinality order
    for v_entry in
      select value
      from jsonb_array_elements(v_tbl -> 'exploded_acl')
      order by (value ->> 'ord')::integer asc
    loop
      v_grantor := v_entry ->> 'grantor';
      v_grantee := v_entry ->> 'grantee';
      v_priv := upper(v_entry ->> 'privilege');
      v_grantable := coalesce((v_entry ->> 'grantable')::boolean, false);

      if v_grantee = v_owner and v_grantor = v_owner then
        continue;
      end if;
      if v_grantor <> v_session_role and not pg_has_role(v_session_role, v_grantor, 'MEMBER') then
        continue;
      end if;

      if v_priv not in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN') then
        raise exception 'Unsupported table privilege in snapshot: %', v_priv;
      end if;

      if v_grantor <> v_session_role then
        execute format('set local role %I', v_grantor);
      end if;

      execute format(
        'grant %s on table public.%I to %s%s',
        v_priv,
        v_relname,
        case when v_grantee = 'PUBLIC' then 'PUBLIC' else format('%I', v_grantee) end,
        case when v_grantable then ' with grant option' else '' end
      );

      execute 'reset role';
    end loop;
  end loop;

  -- 4e. MANDATORY POST-ROLLBACK LITERAL PARITY VERIFICATION
  --     Verifies raw ACL parity, NULL-vs-explicit parity, exploded ACL parity
  --     (exact grantors/grantees/privileges/grantable) for schema public and all
  --     3 tables, function definition + ACL parity, and items.blocks nullability.

  select c.is_nullable
    into v_live_nullable
    from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name = 'items'
     and c.column_name = 'blocks';

  if v_live_nullable is distinct from (v_snapshot ->> 'items_blocks_is_nullable') then
    raise exception 'Nullability parity failed on public.items.blocks: expected %, got %',
      (v_snapshot ->> 'items_blocks_is_nullable'), v_live_nullable;
  end if;

  -- Schema public raw ACL parity AND exploded ACL parity
  select
    n.nspacl is null,
    n.nspacl::text,
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'grantor', a.grantor::regrole::text,
          'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
          'privilege', a.privilege_type,
          'grantable', a.is_grantable
        ) order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end), a.grantor::regrole::text, a.privilege_type
      )
      from aclexplode(n.nspacl) a
    ), '[]'::jsonb)
  into v_live_acl_is_null, v_live_raw_acl, v_live_exploded
  from pg_namespace n
  where n.nspname = 'public';

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'grantor', e ->> 'grantor',
      'grantee', e ->> 'grantee',
      'privilege', e ->> 'privilege',
      'grantable', (e ->> 'grantable')::boolean
    ) order by (e ->> 'grantee'), (e ->> 'grantor'), (e ->> 'privilege')
  ), '[]'::jsonb)
  into v_exp_exploded_canon
  from jsonb_array_elements(v_schema -> 'exploded_acl') e;

  if v_live_acl_is_null is distinct from ((v_schema ->> 'acl_is_null')::boolean) then
    raise exception 'Schema public ACL nullability parity failed: expected %, got %',
      (v_schema ->> 'acl_is_null'), v_live_acl_is_null;
  end if;

  if v_live_exploded is distinct from v_exp_exploded_canon then
    raise exception 'Schema public exploded ACL parity failed: expected %, got %',
      v_exp_exploded_canon, v_live_exploded;
  end if;

  if v_live_raw_acl is distinct from (v_schema ->> 'raw_nspacl') then
    raise exception 'Schema public raw nspacl parity failed: expected %, got %',
      (v_schema ->> 'raw_nspacl'), v_live_raw_acl;
  end if;

  -- Table raw ACL parity AND exploded ACL parity
  for v_tbl in
    select value from jsonb_array_elements(v_snapshot -> 'tables')
  loop
    v_relname := v_tbl ->> 'relname';

    select
      c.relacl is null,
      c.relacl::text,
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'grantor', a.grantor::regrole::text,
            'grantee', case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end,
            'privilege', a.privilege_type,
            'grantable', a.is_grantable
          ) order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end), a.grantor::regrole::text, a.privilege_type
        )
        from aclexplode(c.relacl) a
      ), '[]'::jsonb)
    into v_live_acl_is_null, v_live_raw_acl, v_live_exploded_canon
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = v_relname;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'grantor', e ->> 'grantor',
        'grantee', e ->> 'grantee',
        'privilege', e ->> 'privilege',
        'grantable', (e ->> 'grantable')::boolean
      ) order by (e ->> 'grantee'), (e ->> 'grantor'), (e ->> 'privilege')
    ), '[]'::jsonb)
    into v_exp_exploded_canon
    from jsonb_array_elements(v_tbl -> 'exploded_acl') e;

    v_live_exploded := v_live_exploded_canon;

    if v_live_acl_is_null is distinct from ((v_tbl ->> 'acl_is_null')::boolean) then
      raise exception 'ACL nullability parity failed on public.%: expected %, got %',
        v_relname, (v_tbl ->> 'acl_is_null'), v_live_acl_is_null;
    end if;

    if v_live_exploded is distinct from v_exp_exploded_canon then
      raise exception 'Exploded ACL parity failed on public.%: expected %, got %',
        v_relname, v_exp_exploded_canon, v_live_exploded;
    end if;

    if v_live_raw_acl is distinct from (v_tbl ->> 'raw_relacl') then
      raise exception 'Raw relacl parity failed on public.%: expected %, got %',
        v_relname, (v_tbl ->> 'raw_relacl'), v_live_raw_acl;
    end if;
  end loop;

  -- Function definition parity AND ACL parity (handle_updated_at & seed_armarium_drawers_for_new_user)
  for v_fn in
    select value from jsonb_array_elements(v_snapshot -> 'functions')
  loop
    select p.proacl is null, p.proacl::text, pg_get_functiondef(p.oid)
      into v_live_acl_is_null, v_live_raw_acl, v_live_def
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = (v_fn ->> 'proname')
       and pg_get_function_identity_arguments(p.oid) = (v_fn ->> 'args');

    if v_live_def is distinct from (v_fn ->> 'exact_def') then
      raise exception 'Function definition parity failed on public.%(%): live definition differs from pre-flight snapshot.',
        (v_fn ->> 'proname'), (v_fn ->> 'args');
    end if;

    if v_live_acl_is_null is distinct from ((v_fn ->> 'acl_is_null')::boolean)
       or v_live_raw_acl is distinct from (v_fn ->> 'raw_proacl') then
      raise exception 'Function ACL parity failed on public.%(%): expected (null=%, raw=%), got (null=%, raw=%)',
        (v_fn ->> 'proname'), (v_fn ->> 'args'),
        (v_fn ->> 'acl_is_null'), (v_fn ->> 'raw_proacl'),
        v_live_acl_is_null, v_live_raw_acl;
    end if;
  end loop;

  raise notice 'Phase 1 rollback parity verification PASSED (schema ACL, table raw/exploded ACLs, function definitions/ACLs, and nullability match pre-flight snapshot identically).';
end;
$$;

commit;

notify pgrst, 'reload schema';
