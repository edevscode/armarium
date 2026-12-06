-- ============================================================================
-- ARMARIUM — Supabase Database Schema (Phase 1 Hardened Baseline)
-- For fresh installations: run this entire script in Supabase SQL Editor.
-- For existing databases: run phase1_preflight.sql then phase1_migration.sql.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. TABLES (With Composite Ownership Foreign Keys & NULL-Safe Constraints)
-- ----------------------------------------------------------------------------

-- Cabinet drawers (premade 6 drawers seeded per user + unlimited custom drawers)
create table if not exists public.drawers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  code text not null,
  label text not null,
  subtitle text,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_drawers_user_id unique (user_id, id)
);

-- Nested folders inside any drawer (max depth 64: valid depths 0..63)
create table if not exists public.folders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  drawer_id uuid not null,
  parent_folder_id uuid,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_folders_user_drawer_id unique (user_id, drawer_id, id),
  constraint chk_folders_no_self_parent check (parent_folder_id is null or parent_folder_id <> id),
  constraint folders_user_drawer_fkey
    foreign key (user_id, drawer_id)
    references public.drawers(user_id, id)
    on delete cascade,
  constraint folders_user_drawer_parent_fkey
    foreign key (user_id, drawer_id, parent_folder_id)
    references public.folders(user_id, drawer_id, id)
    on delete cascade
    on update no action
    deferrable initially deferred
);

-- Freeform items living directly inside a drawer or inside any nested folder
create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  drawer_id uuid not null,
  folder_id uuid,
  title text not null default '',
  blocks jsonb not null default '[]'::jsonb,
  encryption_version smallint not null default 0,
  blocks_enc text,
  blocks_iv text,
  block_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_items_blocks_is_array check (blocks is not null and jsonb_typeof(blocks) = 'array'),
  constraint chk_items_blocks_size check (blocks is not null and octet_length(blocks::text) <= 262144),
  constraint chk_items_block_count_nonneg check (block_count is not null and block_count >= 0),
  constraint chk_items_blocks_enc_size check (blocks_enc is null or octet_length(blocks_enc) <= 524288),
  constraint chk_items_encryption_state check (
    encryption_version is not null
    and blocks is not null
    and (
      (encryption_version = 0 and blocks_enc is null and blocks_iv is null)
      or
      (encryption_version = 1 and blocks_enc is not null and blocks_iv is not null and length(blocks_enc) > 0 and length(blocks_iv) > 0)
      or
      (encryption_version = 2 and blocks_enc is not null and blocks_iv is not null and length(blocks_enc) > 0 and length(blocks_iv) > 0 and blocks = '[]'::jsonb)
    )
  ),
  constraint items_user_drawer_fkey
    foreign key (user_id, drawer_id)
    references public.drawers(user_id, id)
    on delete cascade,
  constraint items_user_drawer_folder_fkey
    foreign key (user_id, drawer_id, folder_id)
    references public.folders(user_id, drawer_id, id)
    on delete cascade
    on update no action
    deferrable initially deferred
);

-- Per-user zero-knowledge vault metadata (wrapped DEK + Argon2id KDF parameters only)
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
  storage_used_bytes bigint not null default 0,
  storage_quota_bytes bigint not null default 104857600,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_user_vaults_recovery_pair check (
    (recovery_wrapped_dek is null and recovery_wrap_iv is null)
    or (recovery_wrapped_dek is not null and recovery_wrap_iv is not null)
  ),
  constraint chk_user_vaults_storage_used_nonneg check (
    storage_used_bytes is not null and storage_used_bytes >= 0
  ),
  constraint chk_user_vaults_storage_quota_pos check (
    storage_quota_bytes is not null and storage_quota_bytes > 0
  )
);

-- Per-user encrypted Cloudinary blob ledger (Phase 4)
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

-- ----------------------------------------------------------------------------
-- 2. INDEXES
-- ----------------------------------------------------------------------------

create index if not exists idx_drawers_user_position
  on public.drawers (user_id, position, created_at);

create index if not exists idx_folders_user_drawer_parent
  on public.folders (user_id, drawer_id, parent_folder_id);

create index if not exists idx_items_user_drawer_folder
  on public.items (user_id, drawer_id, folder_id);

create index if not exists idx_user_blobs_user_status
  on public.user_blobs (user_id, status);

-- ----------------------------------------------------------------------------
-- 3. UPDATED_AT TRIGGERS
-- ----------------------------------------------------------------------------

create or replace function public.handle_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_drawers_updated_at on public.drawers;
create trigger set_drawers_updated_at
  before update on public.drawers
  for each row execute function public.handle_updated_at();

drop trigger if exists set_folders_updated_at on public.folders;
create trigger set_folders_updated_at
  before update on public.folders
  for each row execute function public.handle_updated_at();

drop trigger if exists set_items_updated_at on public.items;
create trigger set_items_updated_at
  before update on public.items
  for each row execute function public.handle_updated_at();

drop trigger if exists set_user_vaults_updated_at on public.user_vaults;
create trigger set_user_vaults_updated_at
  before update on public.user_vaults
  for each row execute function public.handle_updated_at();

drop trigger if exists set_user_blobs_updated_at on public.user_blobs;
create trigger set_user_blobs_updated_at
  before update on public.user_blobs
  for each row execute function public.handle_updated_at();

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
-- 4. FOLDER HIERARCHY SERIALIZATION, FINAL-STATE VALIDATION & ATOMIC MOVE RPC
-- ----------------------------------------------------------------------------

create or replace function public.lock_folder_tree()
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

create or replace function public.validate_folder_graph_after_stmt()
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

drop trigger if exists trg_01_lock_folder_tree on public.folders;
create trigger trg_01_lock_folder_tree
  before insert or update or delete on public.folders
  for each statement execute function public.lock_folder_tree();

drop trigger if exists trg_02_validate_folder_graph_ins on public.folders;
create trigger trg_02_validate_folder_graph_ins
  after insert on public.folders
  referencing new table as new_rows
  for each statement execute function public.validate_folder_graph_after_stmt();

drop trigger if exists trg_02_validate_folder_graph_upd on public.folders;
create trigger trg_02_validate_folder_graph_upd
  after update on public.folders
  referencing new table as new_rows
  for each statement execute function public.validate_folder_graph_after_stmt();

create or replace function public.move_folder_tree(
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

  perform pg_advisory_xact_lock(hashtextextended(v_caller_id::text, 1095781709));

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
-- 5. TABLE PRIVILEGES & ROW LEVEL SECURITY (Strict Multi-User Isolation)
-- ----------------------------------------------------------------------------

grant usage on schema public to anon, authenticated;
revoke all on table public.drawers, public.folders, public.items from public, anon, authenticated;
grant select, insert, update, delete on table public.drawers, public.folders, public.items to authenticated;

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

revoke all on function public.lock_folder_tree() from public, anon;
revoke all on function public.validate_folder_graph_after_stmt() from public, anon;
revoke all on function public.move_folder_tree(uuid, uuid, uuid) from public, anon;
grant execute on function public.move_folder_tree(uuid, uuid, uuid) to authenticated;

revoke all on function public.protect_vault_quota_columns() from public, anon, authenticated;
revoke all on function public.reserve_user_blob(uuid, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.finalize_user_blob(uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function public.release_user_blob(uuid, uuid) from public, anon, authenticated;
revoke all on function public.delete_user_blob(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_user_blob(uuid, uuid, text, bigint) to service_role;
grant execute on function public.finalize_user_blob(uuid, uuid, bigint) to service_role;
grant execute on function public.release_user_blob(uuid, uuid) to service_role;
grant execute on function public.delete_user_blob(uuid, text) to service_role;

alter table public.drawers enable row level security;
alter table public.folders enable row level security;
alter table public.items enable row level security;
alter table public.user_vaults enable row level security;
alter table public.user_blobs enable row level security;

-- Encrypted blob ledger policies (read-only for owner; writes managed by server quota RPCs)
drop policy if exists "Users can view own blobs" on public.user_blobs;
create policy "Users can view own blobs"
  on public.user_blobs for select
  to authenticated
  using (auth.uid() = user_id);

-- User vault policies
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

-- Drawers policies
drop policy if exists "Users can view own drawers" on public.drawers;
create policy "Users can view own drawers"
  on public.drawers for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own drawers" on public.drawers;
create policy "Users can insert own drawers"
  on public.drawers for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own drawers" on public.drawers;
create policy "Users can update own drawers"
  on public.drawers for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own drawers" on public.drawers;
create policy "Users can delete own drawers"
  on public.drawers for delete
  to authenticated
  using (auth.uid() = user_id);

-- Folders policies
drop policy if exists "Users can view own folders" on public.folders;
create policy "Users can view own folders"
  on public.folders for select
  to authenticated
  using (auth.uid() = user_id);

-- Folders INSERT policy (allows same-statement multi-row parent+child INSERT under RLS;
-- deferred composite FK folders_user_drawer_parent_fkey enforces parent ownership & drawer match)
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

drop policy if exists "Users can delete own folders" on public.folders;
create policy "Users can delete own folders"
  on public.folders for delete
  to authenticated
  using (auth.uid() = user_id);

-- Items policies
drop policy if exists "Users can view own items" on public.items;
create policy "Users can view own items"
  on public.items for select
  to authenticated
  using (auth.uid() = user_id);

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

drop policy if exists "Users can delete own items" on public.items;
create policy "Users can delete own items"
  on public.items for delete
  to authenticated
  using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 6. AUTO-SEED 6 PREMADE DRAWERS FOR EVERY NEW USER
-- ----------------------------------------------------------------------------

create or replace function public.seed_armarium_drawers_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.drawers (user_id, code, label, subtitle, position)
  values
    (new.id, '01', 'PASSWORDS', 'Accounts & logins', 0),
    (new.id, '02', 'API KEYS', 'Keys & tokens', 1),
    (new.id, '03', 'NOTES', 'Notes & references', 2),
    (new.id, '04', 'CERTIFICATES', 'Credentials & diplomas', 3),
    (new.id, '05', 'DOCUMENTS', 'Personal & legal files', 4),
    (new.id, '06', 'OTHER', 'Miscellaneous', 5);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_seed_drawers on auth.users;
create trigger on_auth_user_created_seed_drawers
  after insert on auth.users
  for each row execute function public.seed_armarium_drawers_for_new_user();

revoke all on function public.seed_armarium_drawers_for_new_user() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 7. REFRESH POSTGREST CACHE
-- ----------------------------------------------------------------------------

notify pgrst, 'reload schema';
