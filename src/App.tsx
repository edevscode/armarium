import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import { Clock, ShieldCheck } from 'lucide-react';
import type {
  CabinetFolder,
  CabinetItem,
  DrawerDefinition,
  DrawerId,
  ExplorerClipboard,
  ItemBlock,
  LockedDraftPayload,
  MigrationCounts,
  VaultMetadata,
} from './types/armarium';
import {
  cleanOAuthCallbackUrl,
  clearPasswordRecoveryActive,
  extractOAuthErrorFromUrl,
  hasOAuthCallbackParams,
  hasPasswordRecoveryParams,
  isPasswordRecoveryActive,
  markPasswordRecoveryActive,
  supabase,
} from './lib/supabase';
import {
  cloneFolderTreeRecords,
  cloneItemRecord,
  createDrawerRecord,
  createFolderRecord,
  createItemRecord,
  deleteDrawerRecord,
  deleteFolderRecord,
  deleteItemRecord,
  findReferencedPublicIds,
  getMigrationCounts,
  isMissingSchemaError,
  isMissingVaultSchemaError,
  loadCabinet,
  loadItemBlocks,
  loadTransientBlocksForItems,
  loadVaultMetadata,
  moveFolderTreeRecords,
  moveItemRecord,
  renameDrawerRecord,
  renameFolderRecord,
  renameItemTitleRecord,
  updateItemRecord,
} from './lib/cabinetService';
import {
  clearPersistedDeviceVault,
  clearVaultKey,
  decryptLockedDraft,
  encryptLockedDraft,
  isDeviceKeyStorageSupported,
  isVaultUnlockedFor,
  persistActiveDekToDevice,
  touchDeviceVaultActivity,
  tryRestoreVaultFromDevice,
} from './lib/vaultCrypto';
import {
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  DEFAULT_VAULT_SETTINGS,
  formatInactivityDuration,
  loadVaultSettings,
  saveVaultSettings,
  type VaultDeviceSettings,
} from './lib/vaultSettings';
import { useIdleLock } from './lib/useIdleLock';
import {
  deleteFromCloudinary,
  fetchAndDecryptAttachment,
  uploadEncryptedAttachment,
} from './lib/cloudinaryService';
import { ArmariumMark } from './components/ArmariumMark';
import { TopBar } from './components/TopBar';
import { CabinetOverview } from './components/CabinetOverview';
import { DrawerExplorer } from './components/DrawerExplorer';
import { ItemDetail } from './components/ItemDetail';
import { AddDrawerSheet } from './components/AddDrawerSheet';
import { AuthPage, type AuthMode } from './components/AuthPage';
import { VaultUnlockScreen } from './components/VaultUnlockScreen';
import { VaultMigrationModal } from './components/VaultMigrationModal';
import { VaultSettingsModal } from './components/VaultSettingsModal';
import { useConfirm, useDialogChoice } from './components/ConfirmDialog';
import { clearSensitiveClipboard } from './components/details/CopyField';

interface RouteState {
  authPage: AuthMode | null;
  drawerId: DrawerId | null;
  folderId: string | null;
  itemId: string | null;
}

const EMPTY_MIGRATION_COUNTS: MigrationCounts = { v0Count: 0, v1Count: 0, v2Count: 0 };

function parseHashRoute(validDrawerIds: Set<string>): RouteState {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw || raw.startsWith('access_token=')) {
    return { authPage: null, drawerId: null, folderId: null, itemId: null };
  }

  const [pathPart, queryPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const params = new URLSearchParams(queryPart ?? '');

  if (parts[0] === 'login') {
    return { authPage: 'signin', drawerId: null, folderId: null, itemId: null };
  }
  if (parts[0] === 'signup') {
    return { authPage: 'signup', drawerId: null, folderId: null, itemId: null };
  }
  if (parts[0] === 'drawer' && parts[1] && validDrawerIds.has(parts[1])) {
    return {
      authPage: null,
      drawerId: parts[1],
      folderId: params.get('folder'),
      itemId: params.get('item'),
    };
  }
  return { authPage: null, drawerId: null, folderId: null, itemId: null };
}

function buildDrawerHash(
  drawerId: DrawerId | null,
  folderId?: string | null,
  itemId?: string | null
): string {
  if (!drawerId) return '#/';
  const params = new URLSearchParams();
  if (folderId) params.set('folder', folderId);
  if (itemId) params.set('item', itemId);
  const qs = params.toString();
  return qs ? `#/drawer/${drawerId}?${qs}` : `#/drawer/${drawerId}`;
}

function getFolderPath(folderId: string | null, folders: CabinetFolder[]): CabinetFolder[] {
  const path: CabinetFolder[] = [];
  const visited = new Set<string>();
  let cursor = folderId;
  while (cursor && !visited.has(cursor) && path.length < 64) {
    visited.add(cursor);
    const found = folders.find((f) => f.id === cursor);
    if (!found) break;
    path.unshift(found);
    cursor = found.parentFolderId;
  }
  return path;
}

function collectDescendantFolderIds(rootId: string, folders: CabinetFolder[]): Set<string> {
  const ids = new Set<string>([rootId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const folder of folders) {
      if (folder.parentFolderId && ids.has(folder.parentFolderId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        expanded = true;
      }
    }
  }
  return ids;
}

function itemMatchesQuery(
  item: CabinetItem,
  query: string,
  drawers: DrawerDefinition[],
  folders: CabinetFolder[]
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const drawerName = drawers.find((d) => d.id === item.drawerId)?.label ?? '';
  const folderNames = getFolderPath(item.folderId, folders).map((f) => f.name);

  return [item.title, drawerName, ...folderNames].some((text) => text.toLowerCase().includes(q));
}

const SAFE_DB_ERROR_MESSAGES: Record<string, string> = {
  'Folder not found': 'That folder could not be found.',
  'Target drawer not found': 'The destination drawer could not be found.',
  'Target parent folder not found in target drawer':
    'The destination folder is not inside the selected drawer.',
  'Cannot move folder inside itself or its descendants':
    'Cannot move a folder inside itself or one of its subfolders.',
  'Circular folder hierarchy is not allowed':
    'Circular folder nesting is not allowed.',
  'Malformed circular folder hierarchy detected':
    'This folder tree cannot be moved because of a corrupted folder loop.',
  'Maximum folder nesting depth (64) exceeded':
    'Maximum folder nesting depth (64 levels) reached.',
};

function formatErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: string; message?: string; name?: string };
    const msg = (e.message ?? '').trim();

    if (msg && SAFE_DB_ERROR_MESSAGES[msg]) {
      return SAFE_DB_ERROR_MESSAGES[msg];
    }
    if (e.name === 'OperationError') {
      return 'Decryption failed for this entry. Verify your vault key or retry.';
    }
    if (msg === 'Vault is locked.') {
      return 'Your vault is locked. Unlock to access encrypted items.';
    }
    if (e.code === '42501') {
      return 'You do not have permission to perform this action.';
    }
    if (e.code === '23503') {
      return 'The selected drawer or folder is no longer available.';
    }
    if (e.code === '23514') {
      return 'This entry exceeds allowed format or size limits.';
    }
    if (
      msg.toLowerCase().includes('abort') ||
      msg.toLowerCase().includes('fetch') ||
      msg.toLowerCase().includes('network')
    ) {
      return 'Connection timed out while syncing. Please check your network and retry.';
    }
  }
  return 'Unable to complete this request. Please try again.';
}

export default function App() {
  const confirm = useConfirm();
  const choose = useDialogChoice();

  // Supabase Auth session state
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authSlow, setAuthSlow] = useState(false);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState<boolean>(
    () => hasPasswordRecoveryParams() || isPasswordRecoveryActive()
  );
  const [isOAuthReturning] = useState<boolean>(() => hasOAuthCallbackParams());
  const [authCallbackError, setAuthCallbackError] = useState<string | null>(() =>
    extractOAuthErrorFromUrl()
  );
  const [authMode, setAuthMode] = useState<AuthMode>(() =>
    window.location.hash.includes('signup') ? 'signup' : 'signin'
  );

  // Zero-knowledge Vault state (DEK itself lives strictly in module-private vaultCrypto.ts)
  const [vaultMeta, setVaultMeta] = useState<VaultMetadata | null>(null);
  const vaultMetaRef = useRef<VaultMetadata | null>(null);
  vaultMetaRef.current = vaultMeta;
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [vaultSchemaMissing, setVaultSchemaMissing] = useState(false);
  const [vaultUnlocked, setVaultUnlocked] = useState(false);
  const [pendingRecoveryKey, setPendingRecoveryKey] = useState<string | null>(null);
  const [lockedDraft, setLockedDraft] = useState<LockedDraftPayload | null>(null);
  const [lockedDraftPublicIds, setLockedDraftPublicIds] = useState<string[]>([]);

  // Per-device vault session & auto-lock settings
  const [vaultSettings, setVaultSettings] = useState<VaultDeviceSettings>(DEFAULT_VAULT_SETTINGS);
  const vaultSettingsRef = useRef<VaultDeviceSettings>(DEFAULT_VAULT_SETTINGS);
  vaultSettingsRef.current = vaultSettings;
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [deviceKeyPersisted, setDeviceKeyPersisted] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const deviceKeySupported = isDeviceKeyStorageSupported();

  // Real-data migration state (0 -> 1 -> 2)
  const [migrationCounts, setMigrationCounts] = useState<MigrationCounts>(EMPTY_MIGRATION_COUNTS);
  const [hasFreshUnlockSinceEncrypt, setHasFreshUnlockSinceEncrypt] = useState(false);
  const [isMigrationModalOpen, setIsMigrationModalOpen] = useState(false);
  const [isMigrationBusy, setIsMigrationBusy] = useState(false);
  const pendingMigrationReopenRef = useRef(false);
  const hasAutoPromptedMigrationRef = useRef(false);

  // Live Supabase Cabinet Data (items are structural metadata only; blocks lazy-loaded per item)
  const [drawers, setDrawers] = useState<DrawerDefinition[]>([]);
  const [folders, setFolders] = useState<CabinetFolder[]>([]);
  const [items, setItems] = useState<CabinetItem[]>([]);
  const itemsRef = useRef<CabinetItem[]>([]);
  itemsRef.current = items;
  const [cabinetLoading, setCabinetLoading] = useState(false);
  const [schemaMissing, setSchemaMissing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  // Explorer navigation & single-item lazy decryption state
  const [openDrawerId, setOpenDrawerId] = useState<DrawerId | null>(null);
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [openItemId, setOpenItemId] = useState<string | null>(null);
  const [openItemBlocks, setOpenItemBlocks] = useState<{
    itemId: string;
    blocks: ItemBlock[];
  } | null>(null);
  const openItemBlocksRef = useRef<{ itemId: string; blocks: ItemBlock[] } | null>(null);
  const [itemBlocksLoading, setItemBlocksLoading] = useState(false);
  const [itemBlocksError, setItemBlocksError] = useState<string | null>(null);
  const itemLoadSeqRef = useRef(0);

  const [draftItem, setDraftItem] = useState<CabinetItem | null>(null);
  const draftItemRef = useRef<CabinetItem | null>(null);
  draftItemRef.current = draftItem;
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const isPersistingDraftRef = useRef(false);
  const [lastVisitedDrawerId, setLastVisitedDrawerId] = useState<DrawerId | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Shared Explorer Clipboard (Cut / Copy / Paste across folders & drawers)
  const [clipboard, setClipboard] = useState<ExplorerClipboard | null>(null);

  // New drawer sheet (Cabinet level only)
  const [isAddDrawerOpen, setIsAddDrawerOpen] = useState(false);

  // Debounce timer + pending metadata flush for live item title editing
  const titleSaveTimer = useRef<number | null>(null);
  const pendingTitleSaveRef = useRef<{ userId: string; itemId: string; title: string } | null>(
    null
  );
  const skipNextHashRestoreRef = useRef(false);

  const setActiveBlocksState = useCallback(
    (next: { itemId: string; blocks: ItemBlock[] } | null) => {
      openItemBlocksRef.current = next;
      setOpenItemBlocks(next);
    },
    []
  );

  const flushPendingTitleSave = useCallback(() => {
    if (titleSaveTimer.current !== null) {
      window.clearTimeout(titleSaveTimer.current);
      titleSaveTimer.current = null;
    }
    const pending = pendingTitleSaveRef.current;
    if (pending) {
      pendingTitleSaveRef.current = null;
      void renameItemTitleRecord(pending.userId, pending.itemId, pending.title).catch(() => {});
    }
  }, []);

  const validDrawerIds = useMemo(() => new Set(drawers.map((d) => d.id)), [drawers]);

  const pushHash = useCallback((hash: string) => {
    if (window.location.hash !== hash) {
      window.history.pushState(null, '', hash);
    }
  }, []);

  // 1. Initialize & subscribe to Supabase Auth session (with timeout watchdog & error surfacing)
  useEffect(() => {
    let active = true;

    const slowTimer = window.setTimeout(() => {
      if (active) setAuthSlow(true);
    }, 4500);

    const failSafeTimer = window.setTimeout(() => {
      if (!active) return;
      cleanOAuthCallbackUrl('#/login');
      setAuthCallbackError(
        'Connection to Supabase timed out while finishing sign-in. Please check your internet/DNS and try again.'
      );
      setAuthReady(true);
    }, 22_000);

    const initAuth = async () => {
      try {
        const initRes = await supabase.auth.initialize();
        if (!active) return;

        if (initRes?.error) {
          cleanOAuthCallbackUrl('#/login');
          const msg = initRes.error.message || 'Could not complete Google sign-in.';
          const friendly =
            msg.toLowerCase().includes('abort') || msg.toLowerCase().includes('fetch')
              ? 'Connection to Supabase timed out during Google sign-in. Please try again.'
              : msg;
          setAuthCallbackError(friendly);
        }

        const { data, error } = await supabase.auth.getSession();
        if (!active) return;

        if (error && !initRes?.error) {
          setAuthCallbackError(error.message);
        }

        if (data.session) {
          if (hasPasswordRecoveryParams() || isPasswordRecoveryActive()) {
            markPasswordRecoveryActive();
            setIsPasswordRecovery(true);
            cleanOAuthCallbackUrl('#/reset-password');
          } else {
            cleanOAuthCallbackUrl('#/');
          }
          setAuthCallbackError(null);
        } else if (hasOAuthCallbackParams() || hasPasswordRecoveryParams() || isPasswordRecoveryActive()) {
          clearPasswordRecoveryActive();
          setIsPasswordRecovery(false);
          cleanOAuthCallbackUrl('#/login');
        }

        setUser(data.session?.user ?? null);
        setAuthReady(true);
      } catch (err) {
        if (!active) return;
        cleanOAuthCallbackUrl('#/login');
        setAuthCallbackError(formatErrorMessage(err));
        setUser(null);
        setAuthReady(true);
      } finally {
        window.clearTimeout(slowTimer);
        window.clearTimeout(failSafeTimer);
      }
    };

    void initAuth();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        markPasswordRecoveryActive();
        setIsPasswordRecovery(true);
        setAuthCallbackError(null);
        cleanOAuthCallbackUrl('#/reset-password');
      } else if (event === 'SIGNED_OUT') {
        clearPasswordRecoveryActive();
        setIsPasswordRecovery(false);
      } else if (event === 'SIGNED_IN' && session) {
        if (!isPasswordRecoveryActive()) {
          cleanOAuthCallbackUrl('#/');
        }
        setAuthCallbackError(null);
      }
      setUser(session?.user ?? null);
      setAuthReady(true);
      window.clearTimeout(slowTimer);
      window.clearTimeout(failSafeTimer);
    });

    return () => {
      active = false;
      window.clearTimeout(slowTimer);
      window.clearTimeout(failSafeTimer);
      subscription.unsubscribe();
    };
  }, []);

  // 2. Load user's vault metadata + migration counts + opt-in trusted-device key when authenticated
  const refreshVaultState = useCallback(
    async (userId: string) => {
      setVaultLoading(true);
      setVaultError(null);
      setVaultSchemaMissing(false);
      setSchemaMissing(false);
      const prefs = loadVaultSettings(userId);
      setVaultSettings(prefs);
      try {
        const [meta, counts] = await Promise.all([
          loadVaultMetadata(userId),
          getMigrationCounts(userId),
        ]);
        setVaultMeta(meta);
        setMigrationCounts(counts);

        if (meta === null) {
          setVaultUnlocked(false);
          setDeviceKeyPersisted(false);
          return;
        }

        if (isVaultUnlockedFor(userId)) {
          setVaultUnlocked(true);
          return;
        }

        if (prefs.keepUnlocked) {
          const restored = await tryRestoreVaultFromDevice(
            userId,
            meta,
            prefs.inactivityTimeoutMs
          );
          if (restored.restored) {
            setVaultUnlocked(true);
            setDeviceKeyPersisted(true);
            return;
          }
          setDeviceKeyPersisted(false);
          if (restored.expired && prefs.actionOnExpire === 'signout') {
            clearPasswordRecoveryActive();
            clearVaultKey();
            await clearPersistedDeviceVault();
            try {
              const { error } = await supabase.auth.signOut();
              if (error) {
                await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
              }
            } catch {
              await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
            }
            setUser(null);
            setAuthMode('signin');
            pushHash('#/login');
            return;
          }
        } else {
          void clearPersistedDeviceVault(userId);
          setDeviceKeyPersisted(false);
        }

        setVaultUnlocked(false);
      } catch (err) {
        if (isMissingVaultSchemaError(err)) {
          setVaultSchemaMissing(true);
        } else if (isMissingSchemaError(err)) {
          setSchemaMissing(true);
        } else {
          setVaultError(formatErrorMessage(err));
        }
      } finally {
        setVaultLoading(false);
      }
    },
    [pushHash]
  );

  useEffect(() => {
    if (!user || isPasswordRecovery) {
      clearVaultKey();
      flushPendingTitleSave();
      setVaultMeta(null);
      setVaultLoading(false);
      setVaultError(null);
      setVaultSchemaMissing(false);
      setVaultUnlocked(false);
      setDeviceKeyPersisted(false);
      setIsSettingsOpen(false);
      setSettingsError(null);
      setVaultSettings(DEFAULT_VAULT_SETTINGS);
      setPendingRecoveryKey(null);
      setLockedDraft(null);
      setLockedDraftPublicIds([]);
      setMigrationCounts(EMPTY_MIGRATION_COUNTS);
      setHasFreshUnlockSinceEncrypt(false);
      setIsMigrationModalOpen(false);
      setIsMigrationBusy(false);
      pendingMigrationReopenRef.current = false;
      hasAutoPromptedMigrationRef.current = false;

      setDrawers([]);
      setFolders([]);
      setItems([]);
      setOpenDrawerId(null);
      setCurrentFolderId(null);
      setOpenItemId(null);
      setActiveBlocksState(null);
      setItemBlocksLoading(false);
      setItemBlocksError(null);
      setDraftItem(null);
      setClipboard(null);
      setSchemaMissing(false);
      setSyncError(null);
      return;
    }

    // If switching accounts in-place, always clear previous DEK
    if (!isVaultUnlockedFor(user.id)) {
      clearVaultKey();
      setVaultUnlocked(false);
      setPendingRecoveryKey(null);
      setLockedDraft(null);
      setLockedDraftPublicIds([]);
    }
    void refreshVaultState(user.id);
  }, [user, isPasswordRecovery, refreshVaultState, flushPendingTitleSave, setActiveBlocksState]);

  // 3. Fetch cabinet structure ONLY once the vault is unlocked (metadata only — never items.blocks)
  const refreshCabinet = useCallback(
    async (userId: string) => {
      setCabinetLoading(true);
      setSchemaMissing(false);
      setVaultSchemaMissing(false);
      setSyncError(null);
      try {
        const [data, counts] = await Promise.all([
          loadCabinet(userId),
          getMigrationCounts(userId),
        ]);
        setDrawers(data.drawers);
        setFolders(data.folders);
        setItems(data.items);
        setMigrationCounts(counts);

        if (skipNextHashRestoreRef.current) {
          skipNextHashRestoreRef.current = false;
          return;
        }

        // Restore valid drawer/folder/item from URL hash if present
        const drawerSet = new Set(data.drawers.map((d) => d.id));
        const route = parseHashRoute(drawerSet);
        if (route.drawerId) {
          setOpenDrawerId(route.drawerId);
          setLastVisitedDrawerId(route.drawerId);
          setCurrentFolderId(
            route.folderId && data.folders.some((f) => f.id === route.folderId)
              ? route.folderId
              : null
          );
          setOpenItemId(
            route.itemId && data.items.some((i) => i.id === route.itemId) ? route.itemId : null
          );
        } else if (
          window.location.hash.includes('login') ||
          window.location.hash.includes('signup') ||
          window.location.hash.includes('access_token=')
        ) {
          pushHash('#/');
        }
      } catch (err) {
        if (isMissingVaultSchemaError(err)) {
          setVaultSchemaMissing(true);
        } else if (isMissingSchemaError(err)) {
          setSchemaMissing(true);
        } else {
          setSyncError(formatErrorMessage(err));
        }
      } finally {
        setCabinetLoading(false);
      }
    },
    [pushHash]
  );

  const isCabinetReady = Boolean(
    user && !isPasswordRecovery && vaultUnlocked && pendingRecoveryKey === null
  );

  useEffect(() => {
    if (!isCabinetReady || !user) return;
    void refreshCabinet(user.id);
  }, [isCabinetReady, user, refreshCabinet]);

  // Auto-open safe migration guide once on first unlock if legacy v0 items exist
  useEffect(() => {
    if (
      isCabinetReady &&
      !cabinetLoading &&
      migrationCounts.v0Count > 0 &&
      !hasAutoPromptedMigrationRef.current
    ) {
      hasAutoPromptedMigrationRef.current = true;
      setIsMigrationModalOpen(true);
    }
  }, [isCabinetReady, cabinetLoading, migrationCounts.v0Count]);

  // 4. Lazy single-item block decryption (clears immediately when leaving item or locking)
  const loadActiveItemBlocks = useCallback(
    async (userId: string, itemId: string) => {
      const seq = ++itemLoadSeqRef.current;
      setItemBlocksLoading(true);
      setItemBlocksError(null);
      try {
        const res = await loadItemBlocks(userId, itemId);
        if (itemLoadSeqRef.current !== seq) return;
        setActiveBlocksState({ itemId, blocks: res.blocks });
        setItems((prev) =>
          prev.map((item) =>
            item.id === itemId &&
            (item.blockCount !== res.blockCount || item.encryptionVersion !== res.encryptionVersion)
              ? { ...item, blockCount: res.blockCount, encryptionVersion: res.encryptionVersion }
              : item
          )
        );
      } catch (err) {
        if (itemLoadSeqRef.current !== seq) return;
        setActiveBlocksState(null);
        setItemBlocksError(formatErrorMessage(err));
      } finally {
        if (itemLoadSeqRef.current === seq) {
          setItemBlocksLoading(false);
        }
      }
    },
    [setActiveBlocksState]
  );

  useEffect(() => {
    if (!isCabinetReady || !user || !openItemId || draftItem !== null) {
      itemLoadSeqRef.current++;
      setActiveBlocksState(null);
      setItemBlocksLoading(false);
      setItemBlocksError(null);
      return;
    }

    if (openItemBlocksRef.current?.itemId === openItemId) {
      return;
    }

    void loadActiveItemBlocks(user.id, openItemId);
  }, [isCabinetReady, user, openItemId, draftItem, loadActiveItemBlocks, setActiveBlocksState]);

  // 5. Synchronize browser Back/Forward with hash routes
  useEffect(() => {
    if (!isCabinetReady) return;
    const syncFromHash = () => {
      const next = parseHashRoute(validDrawerIds);
      setOpenDrawerId(next.drawerId);
      setCurrentFolderId(next.folderId);
      setOpenItemId(next.itemId);
      if (next.drawerId) {
        setLastVisitedDrawerId(next.drawerId);
      }
    };

    window.addEventListener('popstate', syncFromHash);
    window.addEventListener('hashchange', syncFromHash);
    return () => {
      window.removeEventListener('popstate', syncFromHash);
      window.removeEventListener('hashchange', syncFromHash);
    };
  }, [isCabinetReady, validDrawerIds]);

  // 6. Press Escape outside inputs to cancel active Cut/Copy clipboard
  useEffect(() => {
    if (!clipboard) return;
    const handleKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;
      if (e.key === 'Escape' && !isEditing) {
        setClipboard(null);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [clipboard]);

  // Cleanup debounce timer on unmount
  useEffect(() => {
    return () => {
      if (titleSaveTimer.current !== null) {
        window.clearTimeout(titleSaveTimer.current);
      }
    };
  }, []);

  const today = () => new Date().toISOString().slice(0, 10);

  const isDraftDirty = (draft: CabinetItem) =>
    draft.title.trim().length > 0 || draft.blocks.length > 0;

  // 7. Warn before closing/refreshing tab when an unsaved draft or encrypted locked draft exists
  const hasVolatileDraft = (draftItem !== null && isDraftDirty(draftItem)) || lockedDraft !== null;
  useEffect(() => {
    if (!hasVolatileDraft) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasVolatileDraft]);

  // 8. Lock Vault (retains Supabase Auth session, encrypts unsaved dirty draft in RAM before zeroing DEK)
  const handleLockVault = useCallback(
    async (reason: 'manual' | 'idle' | 'verify-migration' = 'manual') => {
      flushPendingTitleSave();

      if (user && draftItem && isDraftDirty(draftItem) && isVaultUnlockedFor(user.id)) {
        try {
          const encrypted = await encryptLockedDraft(user.id, draftItem);
          setLockedDraft(encrypted);
          setLockedDraftPublicIds(
            Array.from(
              new Set(
                draftItem.blocks
                  .map((b) => b.publicId)
                  .filter((pid): pid is string => Boolean(pid))
              )
            )
          );
        } catch {
          // If encryption fails unexpectedly, do not block locking the vault
        }
      }

      clearVaultKey();
      void clearPersistedDeviceVault(user?.id);
      itemLoadSeqRef.current++;
      setVaultUnlocked(false);
      setDeviceKeyPersisted(false);
      setIsSettingsOpen(false);
      setPendingRecoveryKey(null);
      setActiveBlocksState(null);
      setItemBlocksLoading(false);
      setItemBlocksError(null);
      setDraftItem(null);
      setDrawers([]);
      setFolders([]);
      setItems([]);
      setSearchQuery('');
      setClipboard(null);
      setIsAddDrawerOpen(false);
      setSyncError(null);
      void clearSensitiveClipboard();

      if (reason === 'verify-migration') {
        pendingMigrationReopenRef.current = true;
        setIsMigrationModalOpen(false);
      } else {
        setIsMigrationModalOpen(false);
      }
    },
    [user, draftItem, flushPendingTitleSave, setActiveBlocksState]
  );

  // 9. Configurable inactivity auto-lock / auto-sign-out with 60-second pre-lock warning.
  //    When "Keep unlocked on this device" is OFF (or while Recovery Key is displayed),
  //    always enforce the strict 10-minute default lock.
  const effectiveIdleTimeoutMs =
    pendingRecoveryKey !== null || !vaultSettings.keepUnlocked
      ? DEFAULT_INACTIVITY_TIMEOUT_MS
      : vaultSettings.inactivityTimeoutMs;

  const { warningSecondsLeft, resetIdleTimer } = useIdleLock({
    enabled: Boolean(user && !isPasswordRecovery && vaultUnlocked) && !isMigrationBusy,
    timeoutMs: effectiveIdleTimeoutMs,
    warningMs: 60 * 1000,
    onActivity: () => {
      if (
        user &&
        pendingRecoveryKey === null &&
        vaultSettingsRef.current.keepUnlocked &&
        vaultMetaRef.current &&
        isVaultUnlockedFor(user.id)
      ) {
        void touchDeviceVaultActivity(
          user.id,
          vaultMetaRef.current,
          vaultSettingsRef.current.inactivityTimeoutMs
        );
      }
    },
    onLock: () => {
      const hasDirtyDraft =
        draftItemRef.current !== null && isDraftDirty(draftItemRef.current);
      if (
        pendingRecoveryKey === null &&
        vaultSettingsRef.current.keepUnlocked &&
        vaultSettingsRef.current.actionOnExpire === 'signout' &&
        !hasDirtyDraft
      ) {
        void handleSignOut(true);
      } else {
        void handleLockVault('idle');
      }
    },
  });

  // Update per-device session & auto-lock settings
  const handleUpdateVaultSettings = async (next: VaultDeviceSettings): Promise<boolean> => {
    if (!user) return false;
    setSettingsError(null);
    const clean = saveVaultSettings(user.id, next);
    setVaultSettings(clean);

    if (clean.keepUnlocked) {
      if (vaultMetaRef.current && isVaultUnlockedFor(user.id)) {
        const ok = await persistActiveDekToDevice(
          user.id,
          vaultMetaRef.current,
          clean.inactivityTimeoutMs
        );
        setDeviceKeyPersisted(ok);
        if (!ok) {
          const reverted = saveVaultSettings(user.id, { ...clean, keepUnlocked: false });
          setVaultSettings(reverted);
          setSettingsError(
            'This browser mode does not allow keeping your vault unlocked across sessions.'
          );
          return false;
        }
      }
      return true;
    } else {
      await clearPersistedDeviceVault(user.id);
      setDeviceKeyPersisted(false);
      return true;
    }
  };

  // 10. Sign out of Supabase Auth (from VaultUnlockScreen, schema prompt, or password recovery cancel)
  const handleSignOut = async (skipDraftConfirm = false) => {
    if (!skipDraftConfirm && pendingRecoveryKey !== null) {
      const ok = await confirm({
        eyebrow: 'Recovery Key Not Confirmed',
        title: 'Sign out before saving your Recovery Key?',
        description:
          'Your vault has been created. Once you leave this screen, your Recovery Key will be cleared and cannot be shown again.',
        confirmLabel: 'Sign Out Anyway',
        cancelLabel: 'Stay Here',
        tone: 'danger',
      });
      if (!ok) return;
    }

    if (!skipDraftConfirm && lockedDraft !== null) {
      const ok = await confirm({
        eyebrow: 'Unsaved Draft',
        title: 'Sign out and discard unsaved draft?',
        description:
          'An unsaved item draft is currently held in this tab. Signing out will permanently discard it.',
        confirmLabel: 'Sign Out & Discard',
        cancelLabel: 'Stay on Lock Screen',
        tone: 'danger',
      });
      if (!ok) return;
    }

    // Reclaim any encrypted blobs attached to an unsaved locked draft before revoking session JWT
    if (lockedDraftPublicIds.length > 0) {
      await Promise.all(
        lockedDraftPublicIds.map((pid) => deleteFromCloudinary(pid, 'raw').catch(() => false))
      );
    }

    flushPendingTitleSave();
    clearPasswordRecoveryActive();
    clearVaultKey();
    await clearPersistedDeviceVault();
    itemLoadSeqRef.current++;
    setLockedDraft(null);
    setLockedDraftPublicIds([]);
    setPendingRecoveryKey(null);
    setVaultUnlocked(false);
    setDeviceKeyPersisted(false);
    setIsSettingsOpen(false);
    setVaultMeta(null);
    setIsMigrationModalOpen(false);
    setSyncError(null);
    setClipboard(null);
    setIsAddDrawerOpen(false);
    setActiveBlocksState(null);
    setDraftItem(null);
    void clearSensitiveClipboard();

    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
      }
    } catch {
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    }
    setUser(null);
    setAuthMode('signin');
    pushHash('#/login');
  };

  // Post-unlock handler (persists opt-in device key, restores encrypted in-memory draft if held)
  const handlePostVaultUnlock = async (
    updatedMeta?: VaultMetadata,
    keepUnlockedChoice?: boolean
  ) => {
    if (!user) return;

    let activeSettings = vaultSettingsRef.current;
    if (typeof keepUnlockedChoice === 'boolean' && keepUnlockedChoice !== activeSettings.keepUnlocked) {
      activeSettings = saveVaultSettings(user.id, {
        ...activeSettings,
        keepUnlocked: keepUnlockedChoice,
      });
      setVaultSettings(activeSettings);
    }

    const effectiveMeta = updatedMeta ?? vaultMetaRef.current;
    if (activeSettings.keepUnlocked && effectiveMeta) {
      const persisted = await persistActiveDekToDevice(
        user.id,
        effectiveMeta,
        activeSettings.inactivityTimeoutMs
      );
      setDeviceKeyPersisted(persisted);
    } else {
      await clearPersistedDeviceVault(user.id);
      setDeviceKeyPersisted(false);
    }

    if (lockedDraft) {
      try {
        const restored = await decryptLockedDraft(user.id, lockedDraft);
        skipNextHashRestoreRef.current = true;
        setDraftItem({
          ...restored,
          blockCount: restored.blocks.length,
          blocksLoaded: true,
        });
        setOpenDrawerId(restored.drawerId);
        setCurrentFolderId(restored.folderId);
        setOpenItemId(null);
        setLastVisitedDrawerId(restored.drawerId);
      } catch {
        setSyncError('Unable to restore the unsaved draft from tab memory.');
      } finally {
        setLockedDraft(null);
        setLockedDraftPublicIds([]);
      }
    }

    setHasFreshUnlockSinceEncrypt(true);
    setVaultUnlocked(true);

    if (pendingMigrationReopenRef.current) {
      pendingMigrationReopenRef.current = false;
      setIsMigrationModalOpen(true);
    }
  };

  const isSearching = searchQuery.trim().length > 0;

  const activeDrawer = useMemo(
    () => (openDrawerId ? (drawers.find((d) => d.id === openDrawerId) ?? null) : null),
    [drawers, openDrawerId]
  );

  const currentFolder = useMemo(
    () => (currentFolderId ? (folders.find((f) => f.id === currentFolderId) ?? null) : null),
    [folders, currentFolderId]
  );

  const folderPath = useMemo(
    () => getFolderPath(currentFolderId, folders),
    [currentFolderId, folders]
  );

  const childFolders = useMemo(() => {
    if (!openDrawerId) return [];
    return folders.filter(
      (f) => f.drawerId === openDrawerId && f.parentFolderId === currentFolderId
    );
  }, [folders, openDrawerId, currentFolderId]);

  const childItems = useMemo(() => {
    if (!openDrawerId) return [];
    return items.filter(
      (item) => item.drawerId === openDrawerId && item.folderId === currentFolderId
    );
  }, [items, openDrawerId, currentFolderId]);

  const matchingFolders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return folders.filter((folder) => {
      const drawerName = drawers.find((d) => d.id === folder.drawerId)?.label ?? '';
      const pathNames = getFolderPath(folder.id, folders).map((f) => f.name);
      return [drawerName, ...pathNames].some((t) => t.toLowerCase().includes(q));
    });
  }, [searchQuery, folders, drawers]);

  const matchingItems = useMemo(() => {
    if (!isSearching) return [];
    return items.filter((item) => itemMatchesQuery(item, searchQuery, drawers, folders));
  }, [isSearching, items, searchQuery, drawers, folders]);

  const activeItem = useMemo(() => {
    if (!openItemId) return null;
    const base = items.find((i) => i.id === openItemId);
    if (!base) return null;
    if (openItemBlocks && openItemBlocks.itemId === base.id) {
      return {
        ...base,
        blocks: openItemBlocks.blocks,
        blockCount: openItemBlocks.blocks.length,
        blocksLoaded: true,
      };
    }
    return base;
  }, [items, openItemId, openItemBlocks]);

  const displayedItem = draftItem ?? activeItem;

  const displayedItemDrawer = useMemo(
    () =>
      displayedItem ? (drawers.find((d) => d.id === displayedItem.drawerId) ?? null) : null,
    [displayedItem, drawers]
  );

  const displayedItemFolderPath = useMemo(
    () => (displayedItem ? getFolderPath(displayedItem.folderId, folders) : []),
    [displayedItem, folders]
  );

  /**
   * Reference-safe Cloudinary cleanup compatible with lazy-loaded encrypted blocks:
   * only inspects remaining items if blocksToRemove actually contains Cloudinary publicIds.
   */
  const cleanupCloudinaryFilesAsync = async (
    userId: string,
    blocksToRemove: ItemBlock[],
    excludeItemIds: Set<string>
  ) => {
    const uniqueCandidates = new Map<string, ItemBlock>();
    for (const block of blocksToRemove) {
      if (block.publicId && !uniqueCandidates.has(block.publicId)) {
        uniqueCandidates.set(block.publicId, block);
      }
    }
    if (uniqueCandidates.size === 0) return;

    const targetIds = new Set(uniqueCandidates.keys());
    const stillReferenced = await findReferencedPublicIds(userId, excludeItemIds, targetIds);
    if (stillReferenced === null) return;

    for (const [publicId, block] of uniqueCandidates.entries()) {
      if (!stillReferenced.has(publicId)) {
        void deleteFromCloudinary(publicId, block.resourceType ?? 'raw');
      }
    }
  };

  const cleanupDraftAttachments = (draft: CabinetItem) => {
    if (!user) return;
    void cleanupCloudinaryFilesAsync(user.id, draft.blocks, new Set());
  };

  const persistDraftRecord = async (
    draft: CabinetItem,
    options?: { activateInPlace?: boolean }
  ): Promise<{ item: CabinetItem; blocks: ItemBlock[] } | null> => {
    if (!user || isPersistingDraftRef.current) return null;
    isPersistingDraftRef.current = true;
    setSyncError(null);
    setIsSavingDraft(true);
    try {
      const created = await createItemRecord(
        user.id,
        draft.drawerId,
        draft.folderId,
        draft.title.trim() || 'Untitled',
        draft.blocks,
        draft.id
      );
      setItems((prev) => [created.item, ...prev]);
      setMigrationCounts((prev) => ({ ...prev, v2Count: prev.v2Count + 1 }));
      draftItemRef.current = null;
      setDraftItem(null);
      if (options?.activateInPlace) {
        setActiveBlocksState({ itemId: created.item.id, blocks: created.blocks });
        setOpenItemId(created.item.id);
        const nextHash = buildDrawerHash(
          created.item.drawerId,
          created.item.folderId,
          created.item.id
        );
        if (window.location.hash !== nextHash) {
          window.history.replaceState(null, '', nextHash);
        }
      }
      return created;
    } catch (err) {
      setSyncError(formatErrorMessage(err));
      return null;
    } finally {
      isPersistingDraftRef.current = false;
      setIsSavingDraft(false);
    }
  };

  /**
   * Prompts with Save / Discard / Cancel when leaving a non-empty draft.
   * Empty drafts close silently without saving anything.
   */
  const resolveDraftBeforeLeaving = async (): Promise<boolean> => {
    if (!draftItem) return true;
    if (!isDraftDirty(draftItem)) {
      setDraftItem(null);
      return true;
    }

    const decision = await choose({
      eyebrow: 'Unsaved Item',
      title: `Save "${draftItem.title.trim() || 'Untitled'}"?`,
      description:
        'You have an unsaved item open. Save it to your cabinet or discard it before leaving.',
      cancelLabel: 'Cancel',
      secondaryLabel: 'Discard',
      secondaryTone: 'danger',
      confirmLabel: 'Save',
      tone: 'default',
    });

    if (decision === 'cancel') return false;

    if (decision === 'confirm') {
      const saved = await persistDraftRecord(draftItem);
      return saved !== null;
    }

    cleanupDraftAttachments(draftItem);
    setDraftItem(null);
    return true;
  };

  const handleReturnToCabinet = async () => {
    if (!(await resolveDraftBeforeLeaving())) return;
    flushPendingTitleSave();
    setSearchQuery('');
    setOpenDrawerId(null);
    setCurrentFolderId(null);
    setOpenItemId(null);
    setActiveBlocksState(null);
    pushHash('#/');
  };

  const handleOpenDrawer = (drawerId: DrawerId) => {
    if (draftItem) {
      cleanupDraftAttachments(draftItem);
    }
    flushPendingTitleSave();
    setSearchQuery('');
    setOpenDrawerId(drawerId);
    setCurrentFolderId(null);
    setOpenItemId(null);
    setActiveBlocksState(null);
    setDraftItem(null);
    setLastVisitedDrawerId(drawerId);
    pushHash(buildDrawerHash(drawerId));
  };

  const handleOpenFolder = async (drawerId: DrawerId, folderId: string | null) => {
    if (!(await resolveDraftBeforeLeaving())) return;
    flushPendingTitleSave();
    setSearchQuery('');
    setOpenDrawerId(drawerId);
    setCurrentFolderId(folderId);
    setOpenItemId(null);
    setActiveBlocksState(null);
    setLastVisitedDrawerId(drawerId);
    pushHash(buildDrawerHash(drawerId, folderId));
  };

  const handleOpenItem = (item: CabinetItem) => {
    if (draftItem) {
      cleanupDraftAttachments(draftItem);
    }
    flushPendingTitleSave();
    setSearchQuery('');
    setOpenDrawerId(item.drawerId);
    setCurrentFolderId(item.folderId);
    setOpenItemId(item.id);
    setDraftItem(null);
    setLastVisitedDrawerId(item.drawerId);
    pushHash(buildDrawerHash(item.drawerId, item.folderId, item.id));
  };

  // --------------------------------------------------------------------------
  // SUPABASE-BACKED MUTATIONS (ENCRYPTED ITEM BLOCKS)
  // --------------------------------------------------------------------------

  const handleCreateDrawer = async (draft: DrawerDefinition) => {
    if (!user) return;
    setSyncError(null);
    try {
      const created = await createDrawerRecord(user.id, {
        code: String(drawers.length + 1).padStart(2, '0'),
        label: draft.label,
        subtitle: draft.subtitle,
        position: drawers.length,
      });
      setDrawers((prev) => [...prev, created]);
      setOpenDrawerId(created.id);
      setCurrentFolderId(null);
      setOpenItemId(null);
      setActiveBlocksState(null);
      setLastVisitedDrawerId(created.id);
      pushHash(buildDrawerHash(created.id));
    } catch (err) {
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleRenameDrawer = async (drawerId: DrawerId, nextLabel: string) => {
    if (!user) return;
    const upper = nextLabel.toUpperCase();
    const prevDrawers = drawers;
    setDrawers((prev) => prev.map((d) => (d.id === drawerId ? { ...d, label: upper } : d)));
    try {
      await renameDrawerRecord(user.id, drawerId, upper);
    } catch (err) {
      setDrawers(prevDrawers);
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleDeleteDrawer = async (drawerId: DrawerId) => {
    if (!user || drawers.length <= 1) return;
    const targetDrawer = drawers.find((d) => d.id === drawerId);
    if (!targetDrawer) return;

    const folderCount = folders.filter((f) => f.drawerId === drawerId).length;
    const removedItems = items.filter((i) => i.drawerId === drawerId);
    const itemCount = removedItems.length;

    const impactParts: string[] = [];
    if (folderCount > 0) impactParts.push(`${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`);
    if (itemCount > 0) impactParts.push(`${itemCount} ${itemCount === 1 ? 'item' : 'items'}`);

    const ok = await confirm({
      eyebrow: `Drawer ${targetDrawer.code}`,
      title: `Delete "${targetDrawer.label}"?`,
      description:
        impactParts.length > 0
          ? `This will permanently delete ${impactParts.join(' and ')} inside this drawer, including any attached files. This cannot be undone.`
          : 'This empty drawer will be permanently removed from your cabinet.',
      confirmLabel: 'Delete Drawer',
      tone: 'danger',
    });
    if (!ok) return;

    const prevDrawers = drawers;
    const prevFolders = folders;
    const prevItems = items;

    const remaining = drawers
      .filter((d) => d.id !== drawerId)
      .map((d, idx) => ({ ...d, code: String(idx + 1).padStart(2, '0'), position: idx }));

    // Transiently inspect blocks of items with entries before deleting DB rows (for Cloudinary cleanup)
    const idsWithBlocks = removedItems.filter((i) => i.blockCount > 0).map((i) => i.id);
    const removedBlocks =
      idsWithBlocks.length > 0
        ? await loadTransientBlocksForItems(user.id, idsWithBlocks).catch(() => [])
        : [];

    setDrawers(remaining);
    setFolders((prev) => prev.filter((f) => f.drawerId !== drawerId));
    setItems((prev) => prev.filter((i) => i.drawerId !== drawerId));
    if (openDrawerId === drawerId) {
      setSearchQuery('');
      setOpenDrawerId(null);
      setCurrentFolderId(null);
      setOpenItemId(null);
      setActiveBlocksState(null);
      pushHash('#/');
    }

    try {
      await deleteDrawerRecord(user.id, drawerId, remaining);
      void getMigrationCounts(user.id).then(setMigrationCounts).catch(() => {});
      void cleanupCloudinaryFilesAsync(
        user.id,
        removedBlocks,
        new Set(removedItems.map((i) => i.id))
      );
    } catch (err) {
      setDrawers(prevDrawers);
      setFolders(prevFolders);
      setItems(prevItems);
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleCreateFolder = async (
    drawerId: DrawerId,
    parentFolderId: string | null,
    name: string
  ) => {
    if (!user) return;
    setSyncError(null);
    try {
      const created = await createFolderRecord(user.id, drawerId, parentFolderId, name);
      setFolders((prev) => [...prev, created]);
    } catch (err) {
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleRenameFolder = async (folderId: string, nextName: string) => {
    if (!user) return;
    const prevFolders = folders;
    setFolders((prev) =>
      prev.map((f) => (f.id === folderId ? { ...f, name: nextName, updatedAt: today() } : f))
    );
    if (clipboard?.kind === 'folder' && clipboard.id === folderId) {
      setClipboard((prev) => (prev ? { ...prev, label: nextName } : null));
    }
    try {
      await renameFolderRecord(user.id, folderId, nextName);
    } catch (err) {
      setFolders(prevFolders);
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleDeleteFolder = async (folderId: string) => {
    if (!user) return;
    const targetFolder = folders.find((f) => f.id === folderId);
    if (!targetFolder) return;

    const toRemove = collectDescendantFolderIds(folderId, folders);
    const subfolderCount = toRemove.size - 1;
    const removedItems = items.filter((i) => i.folderId && toRemove.has(i.folderId));
    const itemCount = removedItems.length;

    const impactParts: string[] = [];
    if (subfolderCount > 0) {
      impactParts.push(`${subfolderCount} ${subfolderCount === 1 ? 'subfolder' : 'subfolders'}`);
    }
    if (itemCount > 0) {
      impactParts.push(`${itemCount} ${itemCount === 1 ? 'item' : 'items'}`);
    }

    const ok = await confirm({
      eyebrow: 'Permanent Deletion',
      title: `Delete folder "${targetFolder.name}"?`,
      description:
        impactParts.length > 0
          ? `This folder contains ${impactParts.join(' and ')}. Everything inside will be permanently deleted and cannot be recovered.`
          : 'This empty folder will be permanently deleted.',
      confirmLabel: 'Delete Folder',
      tone: 'danger',
    });
    if (!ok) return;

    const prevFolders = folders;
    const prevItems = items;

    const idsWithBlocks = removedItems.filter((i) => i.blockCount > 0).map((i) => i.id);
    const removedBlocks =
      idsWithBlocks.length > 0
        ? await loadTransientBlocksForItems(user.id, idsWithBlocks).catch(() => [])
        : [];

    setFolders((prev) => prev.filter((f) => !toRemove.has(f.id)));
    setItems((prev) => prev.filter((i) => !i.folderId || !toRemove.has(i.folderId)));

    if (clipboard?.kind === 'folder' && toRemove.has(clipboard.id)) {
      setClipboard(null);
    }
    if (currentFolderId && toRemove.has(currentFolderId)) {
      const fallbackParent = targetFolder.parentFolderId ?? null;
      setCurrentFolderId(fallbackParent);
      if (openDrawerId) {
        pushHash(buildDrawerHash(openDrawerId, fallbackParent));
      }
    }

    try {
      await deleteFolderRecord(user.id, folderId);
      void getMigrationCounts(user.id).then(setMigrationCounts).catch(() => {});
      void cleanupCloudinaryFilesAsync(
        user.id,
        removedBlocks,
        new Set(removedItems.map((i) => i.id))
      );
    } catch (err) {
      setFolders(prevFolders);
      setItems(prevItems);
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleCreateBlankItemHere = () => {
    if (!openDrawerId) return;
    flushPendingTitleSave();
    setSyncError(null);
    setOpenItemId(null);
    setActiveBlocksState(null);
    setDraftItem({
      id: crypto.randomUUID(),
      drawerId: openDrawerId,
      folderId: currentFolderId,
      title: '',
      blocks: [],
      blockCount: 0,
      encryptionVersion: 2,
      blocksLoaded: true,
      updatedAt: today(),
    });
  };

  const handleSaveDraft = async () => {
    const activeDraft = draftItemRef.current;
    if (!activeDraft || !activeDraft.title.trim()) return;
    await persistDraftRecord(activeDraft, { activateInPlace: true });
  };

  const handleRenameItem = async (itemId: string, nextTitle: string) => {
    if (!user) return;
    const target = items.find((i) => i.id === itemId);
    if (!target) return;
    const prevItems = items;

    setItems((prev) =>
      prev.map((item) => (item.id === itemId ? { ...item, title: nextTitle, updatedAt: today() } : item))
    );
    if (clipboard?.kind === 'item' && clipboard.id === itemId) {
      setClipboard((prev) => (prev ? { ...prev, label: nextTitle } : null));
    }

    try {
      await renameItemTitleRecord(user.id, itemId, nextTitle);
    } catch (err) {
      setItems(prevItems);
      setSyncError(formatErrorMessage(err));
    }
  };

  const handleItemTitleTyping = (item: CabinetItem, nextTitle: string) => {
    if (!user) return;
    const userId = user.id;
    setItems((prev) =>
      prev.map((i) => (i.id === item.id ? { ...i, title: nextTitle, updatedAt: today() } : i))
    );

    if (titleSaveTimer.current !== null) {
      window.clearTimeout(titleSaveTimer.current);
    }
    pendingTitleSaveRef.current = { userId, itemId: item.id, title: nextTitle };
    titleSaveTimer.current = window.setTimeout(() => {
      pendingTitleSaveRef.current = null;
      titleSaveTimer.current = null;
      void renameItemTitleRecord(userId, item.id, nextTitle).catch((err) => {
        setSyncError(formatErrorMessage(err));
      });
    }, 450);
  };

  const handleUpdateItem = async (updatedItem: CabinetItem): Promise<boolean> => {
    if (!user) return false;
    const prevItems = itemsRef.current;
    const prevBlocks = openItemBlocksRef.current;

    setActiveBlocksState({ itemId: updatedItem.id, blocks: updatedItem.blocks });
    setItems((prev) =>
      prev.map((item) =>
        item.id === updatedItem.id
          ? {
              ...item,
              title: updatedItem.title,
              blockCount: updatedItem.blocks.length,
              updatedAt: updatedItem.updatedAt,
            }
          : item
      )
    );

    try {
      const res = await updateItemRecord(user.id, { ...updatedItem, blocksLoaded: true });
      if (res.encryptionVersion !== updatedItem.encryptionVersion) {
        setItems((prev) =>
          prev.map((item) =>
            item.id === updatedItem.id
              ? { ...item, encryptionVersion: res.encryptionVersion }
              : item
          )
        );
        void getMigrationCounts(user.id).then(setMigrationCounts).catch(() => {});
      }
      return true;
    } catch (err) {
      setItems(prevItems);
      setActiveBlocksState(prevBlocks);
      setSyncError(formatErrorMessage(err));
      return false;
    }
  };

  const handleDeleteItem = async (itemId: string) => {
    if (!user) return;
    const target = items.find((i) => i.id === itemId);
    if (!target) return;

    const loadedBlocks =
      openItemBlocksRef.current?.itemId === itemId ? openItemBlocksRef.current.blocks : null;
    const entryCount = loadedBlocks ? loadedBlocks.length : target.blockCount;
    const attachmentCount = loadedBlocks
      ? loadedBlocks.filter((b) => Boolean(b.publicId || b.fileUrl || b.storagePath)).length
      : 0;
    const label = target.title.trim() || 'Untitled';

    const detailText =
      entryCount > 0
        ? `This item and its ${entryCount} ${entryCount === 1 ? 'entry' : 'entries'}${
            attachmentCount > 0
              ? ` (including ${attachmentCount} attached ${attachmentCount === 1 ? 'file' : 'files'})`
              : ''
          } will be permanently deleted. This cannot be undone.`
        : 'This blank item will be permanently deleted.';

    const ok = await confirm({
      eyebrow: 'Permanent Deletion',
      title: `Delete "${label}"?`,
      description: detailText,
      confirmLabel: 'Delete Item',
      tone: 'danger',
    });
    if (!ok) return;

    const prevItems = items;
    const removedBlocks =
      loadedBlocks ??
      (target.blockCount > 0
        ? await loadTransientBlocksForItems(user.id, [itemId]).catch(() => [])
        : []);

    setItems((prev) => prev.filter((item) => item.id !== itemId));
    if (clipboard?.kind === 'item' && clipboard.id === itemId) {
      setClipboard(null);
    }
    if (openItemId === itemId) {
      setOpenItemId(null);
      setActiveBlocksState(null);
      pushHash(buildDrawerHash(target.drawerId, target.folderId));
    }

    try {
      await deleteItemRecord(user.id, itemId);
      void getMigrationCounts(user.id).then(setMigrationCounts).catch(() => {});
      void cleanupCloudinaryFilesAsync(user.id, removedBlocks, new Set([itemId]));
    } catch (err) {
      setItems(prevItems);
      setSyncError(formatErrorMessage(err));
    }
  };

  // Cut / Copy / Paste Engine (Persisted to Supabase with re-encryption on Copy)
  const handleCutEntry = (kind: 'folder' | 'item', id: string, label: string) => {
    setClipboard({ mode: 'cut', kind, id, label });
  };

  const handleCopyEntry = (kind: 'folder' | 'item', id: string, label: string) => {
    setClipboard({ mode: 'copy', kind, id, label });
  };

  const canPasteInto = (targetDrawerId: DrawerId, targetFolderId: string | null): boolean => {
    if (!clipboard) return false;

    if (clipboard.kind === 'folder') {
      const source = folders.find((f) => f.id === clipboard.id);
      if (!source) return false;

      const subtree = collectDescendantFolderIds(source.id, folders);
      if (targetFolderId && subtree.has(targetFolderId)) return false;

      if (
        clipboard.mode === 'cut' &&
        source.drawerId === targetDrawerId &&
        source.parentFolderId === targetFolderId
      ) {
        return false;
      }
      return true;
    }

    const sourceItem = items.find((i) => i.id === clipboard.id);
    if (!sourceItem) return false;
    if (
      clipboard.mode === 'cut' &&
      sourceItem.drawerId === targetDrawerId &&
      sourceItem.folderId === targetFolderId
    ) {
      return false;
    }
    return true;
  };

  const handlePasteInto = async (targetDrawerId: DrawerId, targetFolderId: string | null) => {
    if (!user || !clipboard || !canPasteInto(targetDrawerId, targetFolderId)) return;
    setSyncError(null);

    if (clipboard.kind === 'item') {
      const source = items.find((i) => i.id === clipboard.id);
      if (!source) return;

      if (clipboard.mode === 'cut') {
        const prevItems = items;
        setItems((prev) =>
          prev.map((i) =>
            i.id === source.id
              ? { ...i, drawerId: targetDrawerId, folderId: targetFolderId, updatedAt: today() }
              : i
          )
        );
        setClipboard(null);
        try {
          await moveItemRecord(user.id, source.id, targetDrawerId, targetFolderId);
        } catch (err) {
          setItems(prevItems);
          setSyncError(formatErrorMessage(err));
        }
      } else {
        const sameLocation =
          source.drawerId === targetDrawerId && source.folderId === targetFolderId;
        try {
          const sourceWithBlocks =
            openItemBlocksRef.current?.itemId === source.id
              ? { ...source, blocks: openItemBlocksRef.current.blocks, blocksLoaded: true }
              : source;
          const cloned = await cloneItemRecord(
            user.id,
            sourceWithBlocks,
            targetDrawerId,
            targetFolderId,
            sameLocation
          );
          setItems((prev) => [cloned, ...prev]);
          setMigrationCounts((prev) => ({ ...prev, v2Count: prev.v2Count + 1 }));
        } catch (err) {
          setSyncError(formatErrorMessage(err));
        }
      }
      return;
    }

    // Folder Cut or Deep Copy
    const sourceFolder = folders.find((f) => f.id === clipboard.id);
    if (!sourceFolder) return;
    const subtreeIds = collectDescendantFolderIds(sourceFolder.id, folders);

    if (clipboard.mode === 'cut') {
      const prevFolders = folders;
      const prevItems = items;

      setFolders((prev) =>
        prev.map((f) => {
          if (f.id === sourceFolder.id) {
            return {
              ...f,
              drawerId: targetDrawerId,
              parentFolderId: targetFolderId,
              updatedAt: today(),
            };
          }
          if (subtreeIds.has(f.id)) {
            return { ...f, drawerId: targetDrawerId };
          }
          return f;
        })
      );
      setItems((prev) =>
        prev.map((i) =>
          i.folderId && subtreeIds.has(i.folderId) ? { ...i, drawerId: targetDrawerId } : i
        )
      );
      setClipboard(null);

      try {
        await moveFolderTreeRecords(sourceFolder.id, targetDrawerId, targetFolderId);
      } catch (err) {
        setFolders(prevFolders);
        setItems(prevItems);
        setSyncError(formatErrorMessage(err));
      }
    } else {
      const sameLocation =
        sourceFolder.drawerId === targetDrawerId &&
        sourceFolder.parentFolderId === targetFolderId;
      try {
        const cloned = await cloneFolderTreeRecords(
          user.id,
          sourceFolder,
          folders,
          items,
          targetDrawerId,
          targetFolderId,
          sameLocation
        );
        setFolders((prev) => [...prev, ...cloned.folders]);
        setItems((prev) => [...cloned.items, ...prev]);
        if (cloned.items.length > 0) {
          setMigrationCounts((prev) => ({
            ...prev,
            v2Count: prev.v2Count + cloned.items.length,
          }));
        }
      } catch (err) {
        setSyncError(formatErrorMessage(err));
      }
    }
  };

  // --------------------------------------------------------------------------
  // RENDER STATES
  // --------------------------------------------------------------------------

  if (!authReady) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center bg-cabinet px-6 text-center text-ink">
        <ArmariumMark className="h-7 w-7 text-ink" />
        <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-ink-muted uppercase">
          {isOAuthReturning ? 'Completing Google sign-in...' : 'Armarium'}
        </p>
        {authSlow && (
          <div className="mt-5 space-y-2">
            <p className="text-[12.5px] text-ink-secondary">
              Waiting for Supabase response...
            </p>
            <button
              type="button"
              onClick={() => {
                cleanOAuthCallbackUrl('#/login');
                setAuthCallbackError('Sign-in was cancelled while waiting for Supabase.');
                setAuthReady(true);
              }}
              className="border border-rule-strong bg-folio px-3 py-1.5 font-mono text-[10.5px] tracking-[0.1em] text-ink uppercase hover:border-ink"
            >
              Return to Sign In
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPage
        mode={authMode}
        initialError={authCallbackError}
        onModeChange={(nextMode) => {
          setAuthMode(nextMode);
          pushHash(nextMode === 'signin' ? '#/login' : '#/signup');
        }}
      />
    );
  }

  if (isPasswordRecovery) {
    return (
      <AuthPage
        mode="recovery"
        onModeChange={(nextMode) => {
          setAuthMode(nextMode);
        }}
        onRecoveryComplete={() => {
          clearPasswordRecoveryActive();
          setIsPasswordRecovery(false);
          cleanOAuthCallbackUrl('#/');
          pushHash('#/');
        }}
        onCancelRecovery={() => {
          clearPasswordRecoveryActive();
          setIsPasswordRecovery(false);
          void handleSignOut(true);
        }}
      />
    );
  }

  if (vaultLoading) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center bg-cabinet px-6 text-center text-ink">
        <ArmariumMark className="h-6 w-6 text-ink" />
        <p className="mt-3 font-mono text-[11px] tracking-[0.16em] text-ink-muted uppercase">
          Checking vault...
        </p>
      </div>
    );
  }

  if (vaultSchemaMissing) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-cabinet px-6 text-ink">
        <div className="max-w-lg border border-rule-strong bg-folio p-7">
          <p className="font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
            Phase 3 Migration Needed
          </p>
          <h1 className="mt-2 font-serif text-[26px] leading-snug text-ink">
            Apply the vault SQL migration in Supabase
          </h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
            You&apos;re signed in as <span className="font-mono text-ink">{user.email}</span>, but
            the <code className="font-mono text-ink">user_vaults</code> table or encrypted item
            columns are not present yet. Run{' '}
            <code className="font-mono text-ink">supabase/phase3_migration.sql</code> in your
            Supabase SQL Editor, then click Retry.
          </p>
          <div className="mt-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void refreshVaultState(user.id)}
              className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] tracking-[0.1em] text-folio uppercase hover:bg-[#2E2B26]"
            >
              Retry Connection
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut(true)}
              className="border border-rule bg-drawer px-3.5 py-2 font-mono text-[11px] tracking-[0.1em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
            >
              Sign Out
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (schemaMissing) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-cabinet px-6 text-ink">
        <div className="max-w-lg border border-rule-strong bg-folio p-7">
          <p className="font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
            Database Setup Needed
          </p>
          <h1 className="mt-2 font-serif text-[26px] leading-snug text-ink">
            Run the SQL schema in Supabase
          </h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
            You&apos;re signed in as <span className="font-mono text-ink">{user.email}</span>, but
            the <code className="font-mono text-ink">drawers</code>,{' '}
            <code className="font-mono text-ink">folders</code>, and{' '}
            <code className="font-mono text-ink">items</code> tables don&apos;t exist yet. Paste and
            run <code className="font-mono text-ink">supabase/schema.sql</code> in your Supabase SQL
            Editor, then click Retry.
          </p>
          <div className="mt-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void refreshVaultState(user.id)}
              className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] tracking-[0.1em] text-folio uppercase hover:bg-[#2E2B26]"
            >
              Retry Connection
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut(true)}
              className="border border-rule bg-drawer px-3.5 py-2 font-mono text-[11px] tracking-[0.1em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
            >
              Sign Out
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (vaultError) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-cabinet px-6 text-ink">
        <div className="max-w-md border border-rule-strong bg-folio p-7">
          <p className="font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
            Connection Interrupted
          </p>
          <h1 className="mt-2 font-serif text-[24px] leading-snug text-ink">
            Unable to load vault status
          </h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">{vaultError}</p>
          <div className="mt-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void refreshVaultState(user.id)}
              className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] tracking-[0.1em] text-folio uppercase hover:bg-[#2E2B26]"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut(true)}
              className="border border-rule bg-drawer px-3.5 py-2 font-mono text-[11px] tracking-[0.1em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
            >
              Sign Out
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (!vaultUnlocked || pendingRecoveryKey !== null) {
    return (
      <VaultUnlockScreen
        userId={user.id}
        userEmail={user.email}
        vaultMeta={vaultMeta}
        pendingRecoveryKey={pendingRecoveryKey}
        legacyItemCount={migrationCounts.v0Count}
        hasLockedDraft={lockedDraft !== null}
        keepUnlockedDefault={vaultSettings.keepUnlocked}
        inactivityDurationLabel={formatInactivityDuration(vaultSettings.inactivityTimeoutMs)}
        deviceKeySupported={deviceKeySupported}
        warningSecondsLeft={pendingRecoveryKey !== null ? warningSecondsLeft : null}
        onResetIdleTimer={resetIdleTimer}
        onVaultCreated={(meta, recoveryKey) => {
          setVaultMeta(meta);
          setPendingRecoveryKey(recoveryKey);
          setVaultUnlocked(true);
          setHasFreshUnlockSinceEncrypt(false);
        }}
        onRecoveryAcknowledged={() => {
          setPendingRecoveryKey(null);
        }}
        onVaultUnlocked={(keepUnlockedChoice) => {
          void handlePostVaultUnlock(undefined, keepUnlockedChoice);
        }}
        onVaultRecovered={(updatedMeta, keepUnlockedChoice) => {
          setVaultMeta(updatedMeta);
          void handlePostVaultUnlock(updatedMeta, keepUnlockedChoice);
        }}
        onVaultSetupConflict={(existingMeta) => {
          setVaultMeta(existingMeta);
          setVaultUnlocked(false);
          setPendingRecoveryKey(null);
        }}
        onVaultReset={() => {
          void clearPersistedDeviceVault(user.id);
          setVaultMeta(null);
          setVaultUnlocked(false);
          setDeviceKeyPersisted(false);
          setPendingRecoveryKey(null);
          setLockedDraft(null);
          setLockedDraftPublicIds([]);
          setHasFreshUnlockSinceEncrypt(false);
          void getMigrationCounts(user.id).then(setMigrationCounts).catch(() => {});
        }}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  const showItemPage = !isSearching && displayedItem !== null && displayedItemDrawer !== null;
  const showExplorer = isSearching || (openDrawerId !== null && !showItemPage);
  const hasPendingMigration = migrationCounts.v0Count > 0 || migrationCounts.v1Count > 0;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-cabinet text-ink">
      <TopBar
        searchQuery={searchQuery}
        onSearchChange={(val) => {
          if (val.trim().length > 0) {
            if (draftItem && !isDraftDirty(draftItem)) {
              setDraftItem(null);
            } else if (draftItem && isDraftDirty(draftItem)) {
              void resolveDraftBeforeLeaving().then((ok) => {
                if (ok) {
                  setSearchQuery(val);
                  setOpenItemId(null);
                  setActiveBlocksState(null);
                }
              });
              return;
            }
            setOpenItemId(null);
            setActiveBlocksState(null);
          }
          setSearchQuery(val);
        }}
        onBrandClick={() => void handleReturnToCabinet()}
        onOpenSettings={() => {
          setSettingsError(null);
          setIsSettingsOpen(true);
        }}
        onLockCabinet={() => void handleLockVault('manual')}
      />

      {/* 60-Second Pre-Lock / Pre-Sign-Out Inactivity Warning Bar */}
      {warningSecondsLeft !== null && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-sienna/45 bg-sienna-soft px-3 py-1.5 text-[11.5px] text-sienna sm:gap-3 sm:px-4 sm:py-2 sm:text-[12.5px] md:px-6"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Clock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
            <span>
              {vaultSettings.keepUnlocked &&
              vaultSettings.actionOnExpire === 'signout' &&
              !(draftItem && isDraftDirty(draftItem))
                ? 'Account will sign out due to inactivity in '
                : 'Vault will lock due to inactivity in '}
              <strong className="font-mono tabular-nums">{warningSecondsLeft}s</strong>.
              {draftItem && isDraftDirty(draftItem)
                ? ' Unsaved draft will be encrypted in tab memory.'
                : ''}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {draftItem && isDraftDirty(draftItem) && draftItem.title.trim().length > 0 && (
              <button
                type="button"
                disabled={isSavingDraft}
                onClick={() => {
                  resetIdleTimer();
                  void handleSaveDraft();
                }}
                className="border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26] disabled:opacity-50"
              >
                Save Draft Now
              </button>
            )}
            <button
              type="button"
              onClick={resetIdleTimer}
              className="border border-sienna/50 bg-folio px-2.5 py-1 font-mono text-[10px] tracking-[0.08em] text-sienna uppercase hover:border-sienna"
            >
              Stay Unlocked
            </button>
          </div>
        </div>
      )}

      {/* Quiet Vault Migration Banner (shown while v0 or v1 rows remain) */}
      {!cabinetLoading && hasPendingMigration && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule-strong bg-drawer/85 px-3 py-1.5 text-[11.5px] text-ink-secondary sm:gap-3 sm:px-4 sm:py-2 sm:text-[12.5px] md:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-sienna" strokeWidth={1.7} />
            <span className="min-w-0 break-words">
              {migrationCounts.v0Count > 0
                ? `${migrationCounts.v0Count} legacy ${migrationCounts.v0Count === 1 ? 'item is' : 'items are'} waiting to be encrypted into your vault.`
                : `${migrationCounts.v1Count} encrypted ${migrationCounts.v1Count === 1 ? 'item still retains' : 'items still retain'} legacy plaintext until verification scrub.`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setIsMigrationModalOpen(true)}
            className="shrink-0 border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
          >
            {migrationCounts.v0Count > 0 ? 'Migrate Now' : 'Complete Scrub'}
          </button>
        </div>
      )}

      {/* Non-intrusive Sync Error Banner */}
      {syncError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-sienna/40 bg-sienna-soft px-3 py-1.5 text-[11.5px] text-sienna sm:gap-3 sm:px-4 sm:py-2 sm:text-[12.5px] md:px-6"
        >
          <span className="min-w-0 flex-1 break-words">{syncError}</span>
          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              onClick={() => void refreshCabinet(user.id)}
              className="border border-sienna/40 bg-folio px-2.5 py-0.5 font-mono text-[10px] tracking-[0.1em] text-sienna uppercase hover:border-sienna"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setSyncError(null)}
              className="font-mono text-[10px] tracking-[0.1em] uppercase underline underline-offset-4"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Initial Loading State */}
      {cabinetLoading ? (
        <main className="flex flex-1 flex-col items-center justify-center bg-cabinet px-6 text-center">
          <ArmariumMark className="h-6 w-6 text-ink" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.16em] text-ink-muted uppercase">
            Opening cabinet...
          </p>
        </main>
      ) : (
        <>
          {/* VIEW 1: THE CABINET HOME */}
          {!showExplorer && !showItemPage && (
            <CabinetOverview
              drawers={drawers}
              folders={folders}
              items={items}
              lastVisitedDrawerId={lastVisitedDrawerId}
              clipboard={clipboard}
              onOpenDrawer={handleOpenDrawer}
              onOpenFolder={(drawerId, folderId) => void handleOpenFolder(drawerId, folderId)}
              onOpenItem={(drawerId, folderId, itemId) => {
                const target = items.find((i) => i.id === itemId);
                if (target) {
                  handleOpenItem(target);
                } else {
                  void handleOpenFolder(drawerId, folderId);
                }
              }}
              onOpenAddDrawer={() => setIsAddDrawerOpen(true)}
              onRenameDrawer={(id, label) => void handleRenameDrawer(id, label)}
              onDeleteDrawer={(id) => void handleDeleteDrawer(id)}
              onPasteIntoDrawer={(drawerId) => void handlePasteInto(drawerId, null)}
              onClearClipboard={() => setClipboard(null)}
            />
          )}

          {/* VIEW 2: FULL-WIDTH ARCHIVAL FILE EXPLORER */}
          {showExplorer && (
            <DrawerExplorer
              drawer={activeDrawer}
              drawers={drawers}
              allFolders={folders}
              allItems={items}
              currentFolder={currentFolder}
              folderPath={folderPath}
              childFolders={childFolders}
              childItems={childItems}
              searchQuery={searchQuery}
              matchingFolders={matchingFolders}
              matchingItems={matchingItems}
              clipboard={clipboard}
              canPasteInto={canPasteInto}
              onBackToCabinet={() => void handleReturnToCabinet()}
              onOpenFolder={(dId, fId) => void handleOpenFolder(dId, fId)}
              onOpenItem={handleOpenItem}
              onCreateFolder={(dId, pId, name) => void handleCreateFolder(dId, pId, name)}
              onRenameFolder={(id, name) => void handleRenameFolder(id, name)}
              onDeleteFolder={(id) => void handleDeleteFolder(id)}
              onCreateBlankItemHere={handleCreateBlankItemHere}
              onRenameItem={(id, title) => void handleRenameItem(id, title)}
              onDeleteItem={(id) => void handleDeleteItem(id)}
              onCutEntry={handleCutEntry}
              onCopyEntry={handleCopyEntry}
              onPasteInto={(dId, fId) => void handlePasteInto(dId, fId)}
              onClearClipboard={() => setClipboard(null)}
              onClearSearch={() => setSearchQuery('')}
            />
          )}

          {/* VIEW 3: CLEAN BLANK FREEFORM ITEM PAGE (Draft or Lazily Decrypted Saved Item) */}
          {showItemPage && displayedItem && displayedItemDrawer && (
            <ItemDetail
              key={displayedItem.id}
              item={displayedItem}
              drawer={displayedItemDrawer}
              folderPath={displayedItemFolderPath}
              isDraft={draftItem !== null}
              isSavingDraft={isSavingDraft}
              isLoadingBlocks={draftItem === null && itemBlocksLoading}
              loadError={draftItem === null ? itemBlocksError : null}
              onRetryLoadBlocks={
                openItemId ? () => void loadActiveItemBlocks(user.id, openItemId) : undefined
              }
              autoFocusTitle={draftItem !== null}
              onBackToExplorer={() => {
                void handleOpenFolder(displayedItemDrawer.id, displayedItem.folderId);
              }}
              onBackToCabinet={() => void handleReturnToCabinet()}
              onNavigateFolder={(folderId) => void handleOpenFolder(displayedItemDrawer.id, folderId)}
              onTitleChange={(item, nextTitle) => {
                if (draftItemRef.current) {
                  const nextDraft = { ...draftItemRef.current, title: nextTitle, updatedAt: today() };
                  draftItemRef.current = nextDraft;
                  setDraftItem(nextDraft);
                } else {
                  handleItemTitleTyping(item, nextTitle);
                }
              }}
              onUpdateItem={async (updated) => {
                if (draftItemRef.current) {
                  const nextDraft: CabinetItem = {
                    ...updated,
                    title: draftItemRef.current.title,
                    blockCount: updated.blocks.length,
                    blocksLoaded: true,
                  };
                  // Auto-save new item immediately once an attachment or entry is added
                  const saved = await persistDraftRecord(nextDraft, { activateInPlace: true });
                  return saved !== null;
                }
                return handleUpdateItem(updated);
              }}
              onSaveDraft={() => void handleSaveDraft()}
              onDeleteItem={(id) => void handleDeleteItem(id)}
              onCutItem={() => {
                handleCutEntry('item', displayedItem.id, displayedItem.title || 'Untitled');
                void handleOpenFolder(displayedItemDrawer.id, displayedItem.folderId);
              }}
              onCopyItem={() => {
                handleCopyEntry('item', displayedItem.id, displayedItem.title || 'Untitled');
              }}
              onUploadAttachment={(file, onProgress) =>
                uploadEncryptedAttachment(user.id, file, onProgress)
              }
              onRollbackAttachment={async (publicId) => {
                await deleteFromCloudinary(publicId, 'raw');
              }}
              onDecryptAttachment={(block) => fetchAndDecryptAttachment(user.id, block)}
              onDeleteAttachment={async (block) => {
                if (!block.publicId) return;
                const duplicateInSameItem = displayedItem.blocks.some(
                  (b) => b.id !== block.id && b.publicId === block.publicId
                );
                if (duplicateInSameItem) return;
                await cleanupCloudinaryFilesAsync(
                  user.id,
                  [block],
                  new Set([displayedItem.id])
                );
              }}
            />
          )}
        </>
      )}

      {/* New Drawer Sheet (Cabinet level only) */}
      <AddDrawerSheet
        isOpen={isAddDrawerOpen}
        nextDrawerCode={String(drawers.length + 1).padStart(2, '0')}
        onClose={() => setIsAddDrawerOpen(false)}
        onCreateDrawer={(draft) => void handleCreateDrawer(draft)}
      />

      {/* Per-Device Vault Session & Auto-Lock Settings */}
      <VaultSettingsModal
        isOpen={isSettingsOpen}
        userEmail={user.email}
        settings={vaultSettings}
        storageSupported={deviceKeySupported}
        deviceKeyPersisted={deviceKeyPersisted}
        error={settingsError}
        onUpdateSettings={(next) => handleUpdateVaultSettings(next)}
        onLockNow={() => void handleLockVault('manual')}
        onSignOut={() => void handleSignOut()}
        onClose={() => setIsSettingsOpen(false)}
      />

      {/* Safe Resumable Real-Data Migration Modal (0 -> 1 -> 2) */}
      <VaultMigrationModal
        isOpen={isMigrationModalOpen}
        userId={user.id}
        counts={migrationCounts}
        hasFreshUnlockSinceEncrypt={hasFreshUnlockSinceEncrypt}
        onCountsUpdated={(nextCounts) => {
          setMigrationCounts(nextCounts);
          // Refresh item metadata versions cleanly when migration completes a stage
          if (user && isCabinetReady) {
            void loadCabinet(user.id)
              .then((data) => {
                setItems(data.items);
              })
              .catch(() => {});
          }
        }}
        onRequireFreshUnlock={() => {
          setHasFreshUnlockSinceEncrypt(false);
        }}
        onRequestLockNow={() => {
          void handleLockVault('verify-migration');
        }}
        onBusyChange={setIsMigrationBusy}
        onClose={() => setIsMigrationModalOpen(false)}
      />
    </div>
  );
}
