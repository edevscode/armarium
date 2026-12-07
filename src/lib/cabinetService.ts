import { supabase } from './supabase';
import { deleteFromCloudinary } from './cloudinaryService';
import { decryptItemBlocks, encryptItemBlocks } from './vaultCrypto';
import type {
  CabinetFolder,
  CabinetItem,
  DrawerDefinition,
  DrawerId,
  ItemBlock,
  MigrationCounts,
  VaultKdfParams,
  VaultMetadata,
} from '../types/armarium';

export const STARTER_DRAWER_BLUEPRINTS: Omit<DrawerDefinition, 'id'>[] = [
  { code: '01', label: 'PASSWORDS', subtitle: 'Accounts & logins', position: 0 },
  { code: '02', label: 'API KEYS', subtitle: 'Keys & tokens', position: 1 },
  { code: '03', label: 'NOTES', subtitle: 'Notes & references', position: 2 },
  { code: '04', label: 'CERTIFICATES', subtitle: 'Credentials & diplomas', position: 3 },
  { code: '05', label: 'DOCUMENTS', subtitle: 'Personal & legal files', position: 4 },
  { code: '06', label: 'OTHER', subtitle: 'Miscellaneous', position: 5 },
];

interface DrawerRow {
  id: string;
  user_id: string;
  code: string;
  label: string;
  subtitle: string | null;
  position: number;
  updated_at: string;
}

interface FolderRow {
  id: string;
  user_id: string;
  drawer_id: string;
  parent_folder_id: string | null;
  name: string;
  updated_at: string;
}

interface ItemMetaRow {
  id: string;
  user_id: string;
  drawer_id: string;
  folder_id: string | null;
  title: string;
  block_count: number;
  encryption_version: number;
  updated_at: string;
}

interface ItemPayloadRow {
  id: string;
  encryption_version: number;
  blocks: ItemBlock[] | null;
  blocks_enc: string | null;
  blocks_iv: string | null;
  block_count: number;
}

interface VaultRow {
  user_id: string;
  vault_version: number;
  kdf_alg: 'argon2id';
  kdf_params: VaultKdfParams;
  kdf_salt: string;
  wrapped_dek: string;
  wrap_iv: string;
  recovery_wrapped_dek: string | null;
  recovery_wrap_iv: string | null;
}

const ITEM_META_SELECT =
  'id, user_id, drawer_id, folder_id, title, block_count, encryption_version, updated_at';

const VAULT_SELECT =
  'user_id, vault_version, kdf_alg, kdf_params, kdf_salt, wrapped_dek, wrap_iv, recovery_wrapped_dek, recovery_wrap_iv';

function formatDate(iso: string | null | undefined): string {
  if (!iso) return new Date().toISOString().slice(0, 10);
  return iso.slice(0, 10);
}

function normalizeEncryptionVersion(value: number | null | undefined): 0 | 1 | 2 {
  if (value === 1) return 1;
  if (value === 2) return 2;
  return 0;
}

function mapDrawer(row: DrawerRow): DrawerDefinition {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    subtitle: row.subtitle ?? undefined,
    position: row.position,
  };
}

function mapFolder(row: FolderRow): CabinetFolder {
  return {
    id: row.id,
    drawerId: row.drawer_id,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    updatedAt: formatDate(row.updated_at),
  };
}

function mapItemMeta(row: ItemMetaRow): CabinetItem {
  return {
    id: row.id,
    drawerId: row.drawer_id,
    folderId: row.folder_id,
    title: row.title,
    blocks: [],
    blockCount: typeof row.block_count === 'number' && row.block_count >= 0 ? row.block_count : 0,
    encryptionVersion: normalizeEncryptionVersion(row.encryption_version),
    blocksLoaded: false,
    updatedAt: formatDate(row.updated_at),
  };
}

function mapVault(row: VaultRow): VaultMetadata {
  return {
    userId: row.user_id,
    vaultVersion: row.vault_version,
    kdfAlg: row.kdf_alg,
    kdfParams: row.kdf_params,
    kdfSalt: row.kdf_salt,
    wrappedDek: row.wrapped_dek,
    wrapIv: row.wrap_iv,
    recoveryWrappedDek: row.recovery_wrapped_dek,
    recoveryWrapIv: row.recovery_wrap_iv,
  };
}

export function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: string; message?: string };
  return (
    record.code === '42P01' ||
    record.code === 'PGRST205' ||
    Boolean(record.message?.includes('does not exist')) ||
    Boolean(record.message?.includes('Could not find the table'))
  );
}

export function isMissingVaultSchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: string; message?: string };
  const msg = record.message ?? '';
  if (record.code === '42703' || record.code === 'PGRST204') {
    return true;
  }
  if (
    (record.code === '42P01' || record.code === 'PGRST205') &&
    (msg.includes('user_vaults') ||
      msg.includes('encryption_version') ||
      msg.includes('blocks_enc') ||
      msg.includes('block_count'))
  ) {
    return true;
  }
  return (
    msg.includes('user_vaults') ||
    msg.includes('encryption_version') ||
    msg.includes('blocks_enc') ||
    msg.includes('blocks_iv') ||
    msg.includes('block_count')
  );
}

// ----------------------------------------------------------------------------
// VAULT METADATA (ZERO-KNOWLEDGE WRAPPED KEYS ONLY)
// ----------------------------------------------------------------------------

export async function loadVaultMetadata(userId: string): Promise<VaultMetadata | null> {
  const { data, error } = await supabase
    .from('user_vaults')
    .select(VAULT_SELECT)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw error;
  return data ? mapVault(data as VaultRow) : null;
}

export async function createVaultMetadata(
  meta: VaultMetadata
): Promise<{ created: boolean; conflict: boolean }> {
  const { error } = await supabase.from('user_vaults').insert({
    user_id: meta.userId,
    vault_version: meta.vaultVersion,
    kdf_alg: meta.kdfAlg,
    kdf_params: meta.kdfParams,
    kdf_salt: meta.kdfSalt,
    wrapped_dek: meta.wrappedDek,
    wrap_iv: meta.wrapIv,
    recovery_wrapped_dek: meta.recoveryWrappedDek,
    recovery_wrap_iv: meta.recoveryWrapIv,
  });

  if (error) {
    // 23505 = unique_violation (e.g. another browser tab created the vault simultaneously)
    if (error.code === '23505') {
      return { created: false, conflict: true };
    }
    throw error;
  }

  return { created: true, conflict: false };
}

export async function updateVaultWrappedDek(
  userId: string,
  patch: {
    kdfSalt: string;
    kdfParams: VaultKdfParams;
    wrappedDek: string;
    wrapIv: string;
  }
): Promise<VaultMetadata> {
  const { data, error } = await supabase
    .from('user_vaults')
    .update({
      kdf_salt: patch.kdfSalt,
      kdf_params: patch.kdfParams,
      wrapped_dek: patch.wrappedDek,
      wrap_iv: patch.wrapIv,
    })
    .eq('user_id', userId)
    .select(VAULT_SELECT)
    .single();

  if (error) throw error;
  return mapVault(data as VaultRow);
}

/**
 * Destructive last-resort vault reset when both the Vault Passphrase and Recovery Key are lost.
 * Cleans up encrypted Cloudinary blobs in public.user_blobs first so quota is reclaimed cleanly,
 * then deletes encrypted items (v1/v2) and removes user_vaults so a fresh vault can be created.
 */
export async function resetUserVaultAndEncryptedItems(userId: string): Promise<void> {
  const { data: blobRows, error: blobsError } = await supabase
    .from('user_blobs')
    .select('public_id')
    .eq('user_id', userId);

  if (blobsError) {
    // Ignore missing table only on pre-Phase-4 schemas; otherwise abort before deleting items
    const code = (blobsError as { code?: string }).code;
    if (code !== '42P01' && code !== 'PGRST205') {
      throw blobsError;
    }
  } else if (blobRows && blobRows.length > 0) {
    for (const row of blobRows as { public_id: string }[]) {
      const ok = await deleteFromCloudinary(row.public_id, 'raw');
      if (!ok) {
        throw new Error(
          'Unable to delete encrypted attachment storage during vault reset. Please retry.'
        );
      }
    }
  }

  const { error: itemsError } = await supabase
    .from('items')
    .delete()
    .eq('user_id', userId)
    .in('encryption_version', [1, 2]);
  if (itemsError) throw itemsError;

  const { error: vaultError } = await supabase
    .from('user_vaults')
    .delete()
    .eq('user_id', userId);
  if (vaultError) throw vaultError;
}

// ----------------------------------------------------------------------------
// CABINET STRUCTURE LOAD (METADATA ONLY — NEVER FETCHES items.blocks / blocks_enc)
// ----------------------------------------------------------------------------

export async function loadCabinet(userId: string): Promise<{
  drawers: DrawerDefinition[];
  folders: CabinetFolder[];
  items: CabinetItem[];
}> {
  const [drawersRes, foldersRes, itemsRes] = await Promise.all([
    supabase
      .from('drawers')
      .select('id, user_id, code, label, subtitle, position, updated_at')
      .eq('user_id', userId)
      .order('position', { ascending: true })
      .order('created_at', { ascending: true }),
    supabase
      .from('folders')
      .select('id, user_id, drawer_id, parent_folder_id, name, updated_at')
      .eq('user_id', userId)
      .order('name', { ascending: true }),
    supabase
      .from('items')
      .select(ITEM_META_SELECT)
      .eq('user_id', userId)
      .order('updated_at', { ascending: false }),
  ]);

  if (drawersRes.error) throw drawersRes.error;
  if (foldersRes.error) throw foldersRes.error;
  if (itemsRes.error) throw itemsRes.error;

  let drawerRows = (drawersRes.data ?? []) as DrawerRow[];

  // Fallback seeding if this account existed before the SQL signup trigger was created
  if (drawerRows.length === 0) {
    const seedPayload = STARTER_DRAWER_BLUEPRINTS.map((bp, idx) => ({
      user_id: userId,
      code: bp.code,
      label: bp.label,
      subtitle: bp.subtitle ?? null,
      position: idx,
    }));

    const seededRes = await supabase
      .from('drawers')
      .insert(seedPayload)
      .select('id, user_id, code, label, subtitle, position, updated_at')
      .order('position', { ascending: true });

    if (seededRes.error) throw seededRes.error;
    drawerRows = (seededRes.data ?? []) as DrawerRow[];
  }

  return {
    drawers: drawerRows.map(mapDrawer),
    folders: ((foldersRes.data ?? []) as FolderRow[]).map(mapFolder),
    items: ((itemsRes.data ?? []) as ItemMetaRow[]).map(mapItemMeta),
  };
}

// ----------------------------------------------------------------------------
// LAZY SINGLE-ITEM BLOCK DECRYPTION & TRANSIENT CLEANUP HELPERS
// ----------------------------------------------------------------------------

async function resolveRowBlocks(userId: string, row: ItemPayloadRow): Promise<ItemBlock[]> {
  const version = normalizeEncryptionVersion(row.encryption_version);
  if (version === 1 || version === 2) {
    if (!row.blocks_enc || !row.blocks_iv) {
      throw new Error('Encrypted item payload is missing.');
    }
    return decryptItemBlocks(userId, row.id, row.blocks_enc, row.blocks_iv);
  }
  return Array.isArray(row.blocks) ? row.blocks : [];
}

export async function loadItemBlocks(
  userId: string,
  itemId: string
): Promise<{
  blocks: ItemBlock[];
  encryptionVersion: 0 | 1 | 2;
  blockCount: number;
}> {
  const { data, error } = await supabase
    .from('items')
    .select('id, encryption_version, blocks, blocks_enc, blocks_iv, block_count')
    .eq('id', itemId)
    .eq('user_id', userId)
    .single();

  if (error) throw error;
  const row = data as ItemPayloadRow;
  const blocks = await resolveRowBlocks(userId, row);
  return {
    blocks,
    encryptionVersion: normalizeEncryptionVersion(row.encryption_version),
    blockCount: blocks.length,
  };
}

/**
 * Transiently loads and decrypts blocks for a small set of items being deleted
 * so any Cloudinary attachments can be cleaned up without retaining plaintext in state.
 */
export async function loadTransientBlocksForItems(
  userId: string,
  itemIds: string[]
): Promise<ItemBlock[]> {
  if (itemIds.length === 0) return [];
  const { data, error } = await supabase
    .from('items')
    .select('id, encryption_version, blocks, blocks_enc, blocks_iv, block_count')
    .eq('user_id', userId)
    .in('id', itemIds);

  if (error) throw error;
  const rows = (data ?? []) as ItemPayloadRow[];
  const collected: ItemBlock[] = [];
  for (const row of rows) {
    try {
      const blocks = await resolveRowBlocks(userId, row);
      collected.push(...blocks);
    } catch {
      // Best-effort cleanup only; never block deletion if an attachment lookup fails
    }
  }
  return collected;
}

/**
 * Checks whether any remaining user item still references one of targetPublicIds
 * (e.g. from Copy/Paste) before destroying a Cloudinary asset.
 * Returns null if the check cannot safely verify all remaining items, signaling
 * the caller to skip remote deletion rather than risk breaking another copy.
 */
export async function findReferencedPublicIds(
  userId: string,
  excludeItemIds: Set<string>,
  targetPublicIds: Set<string>
): Promise<Set<string> | null> {
  if (targetPublicIds.size === 0) return new Set();

  const PAGE_SIZE = 200;
  const MAX_SCAN = 2000;
  const referenced = new Set<string>();
  let scanned = 0;

  while (scanned < MAX_SCAN) {
    const { data, error } = await supabase
      .from('items')
      .select('id, encryption_version, blocks, blocks_enc, blocks_iv, block_count')
      .eq('user_id', userId)
      .gt('block_count', 0)
      .order('id', { ascending: true })
      .range(scanned, scanned + PAGE_SIZE - 1);

    if (error) return null;
    const rows = (data ?? []) as ItemPayloadRow[];
    if (rows.length === 0) break;

    for (const row of rows) {
      if (excludeItemIds.has(row.id)) continue;
      try {
        const blocks = await resolveRowBlocks(userId, row);
        for (const b of blocks) {
          if (b.publicId && targetPublicIds.has(b.publicId)) {
            referenced.add(b.publicId);
          }
        }
        if (referenced.size === targetPublicIds.size) {
          return referenced;
        }
      } catch {
        // Conservative: if any remaining item cannot be inspected, avoid remote destroy
        return null;
      }
    }

    scanned += rows.length;
    if (rows.length < PAGE_SIZE) {
      return referenced;
    }
  }

  // Reached MAX_SCAN with potentially more items remaining — check whether more exist
  const { data: extra, error: extraErr } = await supabase
    .from('items')
    .select('id')
    .eq('user_id', userId)
    .gt('block_count', 0)
    .order('id', { ascending: true })
    .range(MAX_SCAN, MAX_SCAN);

  if (extraErr || (extra && extra.length > 0)) {
    // Too many items to scan safely client-side; skip destructive remote cleanup
    return null;
  }

  return referenced;
}

// ----------------------------------------------------------------------------
// DRAWERS
// ----------------------------------------------------------------------------

export async function createDrawerRecord(
  userId: string,
  input: { code: string; label: string; subtitle?: string; position: number }
): Promise<DrawerDefinition> {
  const { data, error } = await supabase
    .from('drawers')
    .insert({
      user_id: userId,
      code: input.code,
      label: input.label,
      subtitle: input.subtitle ?? null,
      position: input.position,
    })
    .select('id, user_id, code, label, subtitle, position, updated_at')
    .single();

  if (error) throw error;
  return mapDrawer(data as DrawerRow);
}

export async function renameDrawerRecord(
  userId: string,
  drawerId: DrawerId,
  label: string
): Promise<void> {
  const { error } = await supabase
    .from('drawers')
    .update({ label })
    .eq('id', drawerId)
    .eq('user_id', userId);
  if (error) throw error;
}

export async function deleteDrawerRecord(
  userId: string,
  drawerId: DrawerId,
  remainingDrawers: DrawerDefinition[]
): Promise<void> {
  const { error } = await supabase
    .from('drawers')
    .delete()
    .eq('id', drawerId)
    .eq('user_id', userId);
  if (error) throw error;

  // Re-index remaining drawer codes cleanly
  const results = await Promise.all(
    remainingDrawers.map((d, idx) =>
      supabase
        .from('drawers')
        .update({ code: String(idx + 1).padStart(2, '0'), position: idx })
        .eq('id', d.id)
        .eq('user_id', userId)
    )
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) throw failed.error;
}

// ----------------------------------------------------------------------------
// FOLDERS
// ----------------------------------------------------------------------------

export async function createFolderRecord(
  userId: string,
  drawerId: DrawerId,
  parentFolderId: string | null,
  name: string
): Promise<CabinetFolder> {
  const { data, error } = await supabase
    .from('folders')
    .insert({
      user_id: userId,
      drawer_id: drawerId,
      parent_folder_id: parentFolderId,
      name,
    })
    .select('id, user_id, drawer_id, parent_folder_id, name, updated_at')
    .single();

  if (error) throw error;
  return mapFolder(data as FolderRow);
}

export async function renameFolderRecord(
  userId: string,
  folderId: string,
  name: string
): Promise<void> {
  const { error } = await supabase
    .from('folders')
    .update({ name })
    .eq('id', folderId)
    .eq('user_id', userId);
  if (error) throw error;
}

export async function deleteFolderRecord(userId: string, folderId: string): Promise<void> {
  const { error } = await supabase
    .from('folders')
    .delete()
    .eq('id', folderId)
    .eq('user_id', userId);
  if (error) throw error;
}

export async function moveFolderTreeRecords(
  rootFolderId: string,
  targetDrawerId: DrawerId,
  targetParentFolderId: string | null
): Promise<void> {
  const { error } = await supabase.rpc('move_folder_tree', {
    p_root_folder_id: rootFolderId,
    p_target_drawer_id: targetDrawerId,
    p_target_parent_folder_id: targetParentFolderId,
  });

  if (error) throw error;
}

export async function cloneFolderTreeRecords(
  userId: string,
  sourceFolder: CabinetFolder,
  allFolders: CabinetFolder[],
  allItems: CabinetItem[],
  targetDrawerId: DrawerId,
  targetParentFolderId: string | null,
  sameLocation: boolean
): Promise<{ folders: CabinetFolder[]; items: CabinetItem[] }> {
  const idMap = new Map<string, string>();
  const createdFolders: CabinetFolder[] = [];

  // Breadth-first traversal guarantees parent_folder_id exists before inserting children
  let currentLevel: CabinetFolder[] = [sourceFolder];

  while (currentLevel.length > 0) {
    const rowsToInsert = currentLevel.map((f) => {
      const isRoot = f.id === sourceFolder.id;
      const newId = crypto.randomUUID();
      idMap.set(f.id, newId);
      return {
        id: newId,
        user_id: userId,
        drawer_id: targetDrawerId,
        parent_folder_id: isRoot
          ? targetParentFolderId
          : (idMap.get(f.parentFolderId ?? '') ?? targetParentFolderId),
        name: isRoot && sameLocation ? `${f.name} (Copy)` : f.name,
      };
    });

    const { data, error } = await supabase
      .from('folders')
      .insert(rowsToInsert)
      .select('id, user_id, drawer_id, parent_folder_id, name, updated_at');

    if (error) throw error;
    createdFolders.push(...((data ?? []) as FolderRow[]).map(mapFolder));

    const parentIds = new Set(currentLevel.map((f) => f.id));
    currentLevel = allFolders.filter((f) => f.parentFolderId && parentIds.has(f.parentFolderId));
  }

  // Clone and re-encrypt all items contained inside the copied folder tree under new item IDs + IVs
  const sourceItems = allItems.filter((i) => i.folderId && idMap.has(i.folderId));
  let createdItems: CabinetItem[] = [];

  if (sourceItems.length > 0) {
    const itemRows = [];
    for (const item of sourceItems) {
      const sourceBlocks = item.blocksLoaded
        ? item.blocks
        : (await loadItemBlocks(userId, item.id)).blocks;
      const clonedBlocks: ItemBlock[] = sourceBlocks.map((b) => ({
        ...b,
        id: crypto.randomUUID(),
      }));
      const newItemId = crypto.randomUUID();
      const { blocksEnc, blocksIv } = await encryptItemBlocks(userId, newItemId, clonedBlocks);

      itemRows.push({
        id: newItemId,
        user_id: userId,
        drawer_id: targetDrawerId,
        folder_id: idMap.get(item.folderId!) ?? null,
        title: item.title,
        blocks: [],
        blocks_enc: blocksEnc,
        blocks_iv: blocksIv,
        block_count: clonedBlocks.length,
        encryption_version: 2,
      });
    }

    const { data, error } = await supabase
      .from('items')
      .insert(itemRows)
      .select(ITEM_META_SELECT);

    if (error) throw error;
    createdItems = ((data ?? []) as ItemMetaRow[]).map(mapItemMeta);
  }

  return { folders: createdFolders, items: createdItems };
}

// ----------------------------------------------------------------------------
// ITEMS (ENCRYPTED AT REST IN CLIENT)
// ----------------------------------------------------------------------------

export async function createItemRecord(
  userId: string,
  drawerId: DrawerId,
  folderId: string | null,
  title = '',
  blocks: ItemBlock[] = [],
  preferredId?: string
): Promise<{ item: CabinetItem; blocks: ItemBlock[] }> {
  const newItemId = preferredId ?? crypto.randomUUID();
  const { blocksEnc, blocksIv } = await encryptItemBlocks(userId, newItemId, blocks);

  const { data, error } = await supabase
    .from('items')
    .insert({
      id: newItemId,
      user_id: userId,
      drawer_id: drawerId,
      folder_id: folderId,
      title,
      blocks: [],
      blocks_enc: blocksEnc,
      blocks_iv: blocksIv,
      block_count: blocks.length,
      encryption_version: 2,
    })
    .select(ITEM_META_SELECT)
    .single();

  if (error) throw error;
  return {
    item: mapItemMeta(data as ItemMetaRow),
    blocks,
  };
}

export async function renameItemTitleRecord(
  userId: string,
  itemId: string,
  title: string
): Promise<void> {
  const { error } = await supabase
    .from('items')
    .update({ title })
    .eq('id', itemId)
    .eq('user_id', userId);

  if (error) throw error;
}

export async function updateItemRecord(
  userId: string,
  item: CabinetItem
): Promise<{ encryptionVersion: 1 | 2; blockCount: number }> {
  if (!item.blocksLoaded) {
    throw new Error('Cannot save item before its encrypted contents have finished loading.');
  }

  const { blocksEnc, blocksIv } = await encryptItemBlocks(userId, item.id, item.blocks);
  const targetVersion: 1 | 2 = item.encryptionVersion === 2 ? 2 : 1;

  // For v0/v1 items not yet explicitly scrubbed, keep legacy blocks intact while storing
  // authoritative encrypted blocks_enc at version 1 until the user completes Stage 3 scrub.
  const payload =
    targetVersion === 2
      ? {
          title: item.title,
          blocks: [],
          blocks_enc: blocksEnc,
          blocks_iv: blocksIv,
          block_count: item.blocks.length,
          encryption_version: 2,
        }
      : {
          title: item.title,
          blocks_enc: blocksEnc,
          blocks_iv: blocksIv,
          block_count: item.blocks.length,
          encryption_version: 1,
        };

  const { error } = await supabase
    .from('items')
    .update(payload)
    .eq('id', item.id)
    .eq('user_id', userId);

  if (error) throw error;
  return { encryptionVersion: targetVersion, blockCount: item.blocks.length };
}

export async function deleteItemRecord(userId: string, itemId: string): Promise<void> {
  const { error } = await supabase
    .from('items')
    .delete()
    .eq('id', itemId)
    .eq('user_id', userId);
  if (error) throw error;
}

export async function moveItemRecord(
  userId: string,
  itemId: string,
  targetDrawerId: DrawerId,
  targetFolderId: string | null
): Promise<void> {
  const { error } = await supabase
    .from('items')
    .update({ drawer_id: targetDrawerId, folder_id: targetFolderId })
    .eq('id', itemId)
    .eq('user_id', userId);

  if (error) throw error;
}

export async function cloneItemRecord(
  userId: string,
  source: CabinetItem,
  targetDrawerId: DrawerId,
  targetFolderId: string | null,
  sameLocation: boolean
): Promise<CabinetItem> {
  const nextTitle = sameLocation ? `${source.title || 'Untitled'} (Copy)` : source.title;
  const sourceBlocks = source.blocksLoaded
    ? source.blocks
    : (await loadItemBlocks(userId, source.id)).blocks;
  const clonedBlocks: ItemBlock[] = sourceBlocks.map((b) => ({
    ...b,
    id: crypto.randomUUID(),
  }));

  const { item } = await createItemRecord(
    userId,
    targetDrawerId,
    targetFolderId,
    nextTitle,
    clonedBlocks
  );
  return item;
}

// ----------------------------------------------------------------------------
// PHASE 3 REAL-DATA MIGRATION (SAFE, RESUMABLE, IDEMPOTENT 0 -> 1 -> 2)
// ----------------------------------------------------------------------------

export async function getMigrationCounts(userId: string): Promise<MigrationCounts> {
  const { data, error } = await supabase
    .from('items')
    .select('encryption_version')
    .eq('user_id', userId);

  if (error) throw error;
  let v0Count = 0;
  let v1Count = 0;
  let v2Count = 0;

  for (const row of (data ?? []) as Array<{ encryption_version: number }>) {
    const v = normalizeEncryptionVersion(row.encryption_version);
    if (v === 0) v0Count++;
    else if (v === 1) v1Count++;
    else v2Count++;
  }

  return { v0Count, v1Count, v2Count };
}

export async function loadMigrationQueue(
  userId: string,
  version: 0 | 1
): Promise<Array<{ id: string; title: string; blockCount: number }>> {
  const { data, error } = await supabase
    .from('items')
    .select('id, title, block_count')
    .eq('user_id', userId)
    .eq('encryption_version', version)
    .order('created_at', { ascending: true });

  if (error) throw error;
  return ((data ?? []) as Array<{ id: string; title: string; block_count: number }>).map((r) => ({
    id: r.id,
    title: r.title || 'Untitled',
    blockCount: r.block_count ?? 0,
  }));
}

/**
 * Stage 2 (0 -> 1): Encrypts a single legacy plaintext item, writes blocks_enc + blocks_iv
 * while leaving legacy blocks intact, then reads the row back from Postgres, decrypts it,
 * and verifies exact canonical equality before completing. Reverts safely to v0 on mismatch.
 */
export async function migrateSingleItemToV1(
  userId: string,
  itemId: string
): Promise<'migrated' | 'already_migrated'> {
  const { data: source, error: loadErr } = await supabase
    .from('items')
    .select('id, encryption_version, blocks')
    .eq('id', itemId)
    .eq('user_id', userId)
    .single();

  if (loadErr) throw loadErr;
  const sourceRow = source as { id: string; encryption_version: number; blocks: ItemBlock[] | null };
  if (normalizeEncryptionVersion(sourceRow.encryption_version) !== 0) {
    return 'already_migrated';
  }

  const originalBlocks: ItemBlock[] = Array.isArray(sourceRow.blocks) ? sourceRow.blocks : [];
  const originalCanonical = JSON.stringify(originalBlocks);

  const { blocksEnc, blocksIv } = await encryptItemBlocks(userId, itemId, originalBlocks);

  const { data: updatedRows, error: updateErr } = await supabase
    .from('items')
    .update({
      blocks_enc: blocksEnc,
      blocks_iv: blocksIv,
      block_count: originalBlocks.length,
      encryption_version: 1,
    })
    .eq('id', itemId)
    .eq('user_id', userId)
    .eq('encryption_version', 0)
    .select('id');

  if (updateErr) throw updateErr;
  if (!updatedRows || updatedRows.length === 0) {
    return 'already_migrated';
  }

  // Mandatory fresh read-back verification from Postgres
  try {
    const { data: readBack, error: readBackErr } = await supabase
      .from('items')
      .select('id, encryption_version, blocks_enc, blocks_iv')
      .eq('id', itemId)
      .eq('user_id', userId)
      .single();

    if (readBackErr) throw readBackErr;
    const rb = readBack as {
      id: string;
      encryption_version: number;
      blocks_enc: string | null;
      blocks_iv: string | null;
    };

    if (rb.encryption_version !== 1 || !rb.blocks_enc || !rb.blocks_iv) {
      throw new Error('Read-back verification found incomplete encrypted payload.');
    }

    const decrypted = await decryptItemBlocks(userId, itemId, rb.blocks_enc, rb.blocks_iv);
    if (JSON.stringify(decrypted) !== originalCanonical) {
      throw new Error('Decrypted read-back payload did not match original item contents.');
    }

    return 'migrated';
  } catch (verifyErr) {
    // Revert cleanly back to v0; legacy blocks column was never touched
    await supabase
      .from('items')
      .update({
        encryption_version: 0,
        blocks_enc: null,
        blocks_iv: null,
      })
      .eq('id', itemId)
      .eq('user_id', userId)
      .eq('encryption_version', 1);

    throw verifyErr;
  }
}

/**
 * Post-unlock verification before Stage 3 scrub: confirms every v1 row decrypts cleanly
 * with the freshly unwrapped DEK.
 */
export async function verifyAllV1ItemsDecrypt(
  userId: string,
  onProgress?: (done: number, total: number) => void
): Promise<{ verified: number }> {
  const { data, error } = await supabase
    .from('items')
    .select('id, blocks_enc, blocks_iv')
    .eq('user_id', userId)
    .eq('encryption_version', 1)
    .order('created_at', { ascending: true });

  if (error) throw error;
  const rows = (data ?? []) as Array<{
    id: string;
    blocks_enc: string | null;
    blocks_iv: string | null;
  }>;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.blocks_enc || !row.blocks_iv) {
      throw new Error('Found an encrypted item missing ciphertext or IV.');
    }
    await decryptItemBlocks(userId, row.id, row.blocks_enc, row.blocks_iv);
    onProgress?.(i + 1, rows.length);
  }

  return { verified: rows.length };
}

/**
 * Stage 3 (1 -> 2, irreversible): Verifies decryption one last time, then scrubs
 * legacy plaintext blocks to '[]' and promotes encryption_version to 2.
 */
export async function scrubSingleV1ItemToV2(
  userId: string,
  itemId: string
): Promise<'scrubbed' | 'already_scrubbed'> {
  const { data, error: loadErr } = await supabase
    .from('items')
    .select('id, encryption_version, blocks_enc, blocks_iv')
    .eq('id', itemId)
    .eq('user_id', userId)
    .single();

  if (loadErr) throw loadErr;
  const row = data as {
    id: string;
    encryption_version: number;
    blocks_enc: string | null;
    blocks_iv: string | null;
  };

  const version = normalizeEncryptionVersion(row.encryption_version);
  if (version === 2) return 'already_scrubbed';
  if (version !== 1 || !row.blocks_enc || !row.blocks_iv) {
    throw new Error('Item is not in verified encrypted state (v1); refusing to scrub.');
  }

  const verifiedBlocks = await decryptItemBlocks(userId, itemId, row.blocks_enc, row.blocks_iv);

  const { error: updateErr } = await supabase
    .from('items')
    .update({
      blocks: [],
      block_count: verifiedBlocks.length,
      encryption_version: 2,
    })
    .eq('id', itemId)
    .eq('user_id', userId)
    .eq('encryption_version', 1);

  if (updateErr) throw updateErr;
  return 'scrubbed';
}

/**
 * Generates and downloads a local JSON backup of all v0/v1 items before Stage 3 scrub.
 * Runs purely client-side and revokes the temporary object URL immediately.
 */
export async function exportUserMigrationBackup(
  userId: string
): Promise<{ itemCount: number; filename: string }> {
  const [drawersRes, foldersRes, itemsRes] = await Promise.all([
    supabase
      .from('drawers')
      .select('id, code, label, subtitle')
      .eq('user_id', userId)
      .order('position', { ascending: true }),
    supabase
      .from('folders')
      .select('id, drawer_id, parent_folder_id, name')
      .eq('user_id', userId)
      .order('name', { ascending: true }),
    supabase
      .from('items')
      .select('id, drawer_id, folder_id, title, encryption_version, blocks, blocks_enc, blocks_iv, updated_at')
      .eq('user_id', userId)
      .in('encryption_version', [0, 1])
      .order('created_at', { ascending: true }),
  ]);

  if (drawersRes.error) throw drawersRes.error;
  if (foldersRes.error) throw foldersRes.error;
  if (itemsRes.error) throw itemsRes.error;

  const rawItems = (itemsRes.data ?? []) as Array<{
    id: string;
    drawer_id: string;
    folder_id: string | null;
    title: string;
    encryption_version: number;
    blocks: ItemBlock[] | null;
    blocks_enc: string | null;
    blocks_iv: string | null;
    updated_at: string;
  }>;

  const exportedItems = [];
  for (const row of rawItems) {
    const blocks =
      normalizeEncryptionVersion(row.encryption_version) === 1 && row.blocks_enc && row.blocks_iv
        ? await decryptItemBlocks(userId, row.id, row.blocks_enc, row.blocks_iv)
        : Array.isArray(row.blocks)
          ? row.blocks
          : [];

    exportedItems.push({
      id: row.id,
      drawerId: row.drawer_id,
      folderId: row.folder_id,
      title: row.title,
      encryptionVersion: normalizeEncryptionVersion(row.encryption_version),
      updatedAt: row.updated_at,
      blocks,
    });
  }

  const payload = {
    application: 'ARMARIUM',
    exportedAt: new Date().toISOString(),
    warning:
      'This file contains unencrypted item entries exported prior to vault plaintext scrub. Store offline safely and delete once verified.',
    drawers: drawersRes.data ?? [],
    folders: foldersRes.data ?? [],
    items: exportedItems,
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `armarium-vault-backup-${stamp}.json`;

  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { itemCount: exportedItems.length, filename };
}
