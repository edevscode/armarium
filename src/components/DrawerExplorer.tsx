import { useRef, useState, type FormEvent, type MouseEvent, type TouchEvent } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  MoreVertical,
  X,
} from 'lucide-react';
import type {
  CabinetFolder,
  CabinetItem,
  DrawerDefinition,
  DrawerId,
  ExplorerClipboard,
} from '../types/armarium';
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from './ContextMenu';

interface DrawerExplorerProps {
  drawer: DrawerDefinition | null;
  drawers: DrawerDefinition[];
  allFolders: CabinetFolder[];
  allItems: CabinetItem[];
  currentFolder: CabinetFolder | null;
  folderPath: CabinetFolder[];
  childFolders: CabinetFolder[];
  childItems: CabinetItem[];
  searchQuery: string;
  matchingFolders: CabinetFolder[];
  matchingItems: CabinetItem[];
  clipboard: ExplorerClipboard | null;
  canPasteInto: (targetDrawerId: DrawerId, targetFolderId: string | null) => boolean;
  onBackToCabinet: () => void;
  onOpenFolder: (drawerId: DrawerId, folderId: string | null) => void;
  onOpenItem: (item: CabinetItem) => void;
  onCreateFolder: (drawerId: DrawerId, parentFolderId: string | null, name: string) => void;
  onRenameFolder: (folderId: string, nextName: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onCreateBlankItemHere: () => void;
  onRenameItem: (itemId: string, nextTitle: string) => void;
  onDeleteItem: (itemId: string) => void;
  onCutEntry: (kind: 'folder' | 'item', id: string, label: string) => void;
  onCopyEntry: (kind: 'folder' | 'item', id: string, label: string) => void;
  onPasteInto: (targetDrawerId: DrawerId, targetFolderId: string | null) => void;
  onClearClipboard: () => void;
  onClearSearch: () => void;
}

function countDirectContents(
  folderId: string,
  allFolders: CabinetFolder[],
  allItems: CabinetItem[]
): string {
  const subFolders = allFolders.filter((f) => f.parentFolderId === folderId).length;
  const directItems = allItems.filter((i) => i.folderId === folderId).length;

  const parts: string[] = [];
  if (subFolders > 0) parts.push(`${subFolders} ${subFolders === 1 ? 'folder' : 'folders'}`);
  if (directItems > 0) parts.push(`${directItems} ${directItems === 1 ? 'item' : 'items'}`);
  return parts.length > 0 ? parts.join(' · ') : 'Empty';
}

function buildLocationPath(
  drawerId: DrawerId,
  folderId: string | null,
  drawers: DrawerDefinition[],
  allFolders: CabinetFolder[]
): string {
  const drawer = drawers.find((d) => d.id === drawerId);
  const segments: string[] = drawer ? [`${drawer.code} ${drawer.label}`] : [];
  const folderNames: string[] = [];
  const visited = new Set<string>();
  let cursor = folderId;
  while (cursor && !visited.has(cursor) && folderNames.length < 64) {
    visited.add(cursor);
    const found = allFolders.find((f) => f.id === cursor);
    if (!found) break;
    folderNames.unshift(found.name);
    cursor = found.parentFolderId;
  }
  return [...segments, ...folderNames].join(' / ');
}

export function DrawerExplorer({
  drawer,
  drawers,
  allFolders,
  allItems,
  currentFolder,
  folderPath,
  childFolders,
  childItems,
  searchQuery,
  matchingFolders,
  matchingItems,
  clipboard,
  canPasteInto,
  onBackToCabinet,
  onOpenFolder,
  onOpenItem,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onCreateBlankItemHere,
  onRenameItem,
  onDeleteItem,
  onCutEntry,
  onCopyEntry,
  onPasteInto,
  onClearClipboard,
  onClearSearch,
}: DrawerExplorerProps) {
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingTarget, setRenamingTarget] = useState<{
    kind: 'folder' | 'item';
    id: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const longPressTimer = useRef<number | null>(null);

  const isSearching = searchQuery.trim().length > 0;

  const clearLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  const makeTouchHandlers = (openAt: (x: number, y: number) => void) => ({
    onTouchStart: (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch) return;
      const { clientX, clientY } = touch;
      clearLongPress();
      longPressTimer.current = window.setTimeout(() => {
        openAt(clientX, clientY);
      }, 450);
    },
    onTouchEnd: clearLongPress,
    onTouchMove: clearLongPress,
    onTouchCancel: clearLongPress,
  });

  const handleNewFolderSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!drawer || !newFolderName.trim()) return;
    onCreateFolder(drawer.id, currentFolder?.id ?? null, newFolderName.trim());
    setNewFolderName('');
    setIsCreatingFolder(false);
  };

  const startRenaming = (kind: 'folder' | 'item', id: string, currentName: string) => {
    setRenamingTarget({ kind, id });
    setRenameValue(currentName);
  };

  const commitRename = (e: FormEvent) => {
    e.preventDefault();
    if (!renamingTarget) return;
    const clean = renameValue.trim();
    if (clean) {
      if (renamingTarget.kind === 'folder') {
        onRenameFolder(renamingTarget.id, clean);
      } else {
        onRenameItem(renamingTarget.id, clean);
      }
    }
    setRenamingTarget(null);
    setRenameValue('');
  };

  const handleGoUp = () => {
    if (!drawer) return;
    if (currentFolder) {
      onOpenFolder(drawer.id, currentFolder.parentFolderId);
    } else {
      onBackToCabinet();
    }
  };

  const openFolderContextMenu = (folder: CabinetFolder, x: number, y: number) => {
    const canPasteHere = canPasteInto(folder.drawerId, folder.id);
    const items: ContextMenuItem[] = [
      {
        id: 'open',
        label: 'Open',
        shortcut: 'Enter',
        onSelect: () => onOpenFolder(folder.drawerId, folder.id),
      },
      {
        id: 'cut',
        label: 'Cut',
        shortcut: 'Ctrl+X',
        separatorBefore: true,
        onSelect: () => onCutEntry('folder', folder.id, folder.name),
      },
      {
        id: 'copy',
        label: 'Copy',
        shortcut: 'Ctrl+C',
        onSelect: () => onCopyEntry('folder', folder.id, folder.name),
      },
      {
        id: 'paste-into',
        label: clipboard ? `Paste "${clipboard.label}" inside` : 'Paste inside',
        shortcut: 'Ctrl+V',
        disabled: !canPasteHere,
        onSelect: () => onPasteInto(folder.drawerId, folder.id),
      },
      {
        id: 'rename',
        label: 'Rename',
        shortcut: 'F2',
        separatorBefore: true,
        onSelect: () => startRenaming('folder', folder.id, folder.name),
      },
      {
        id: 'delete',
        label: 'Delete',
        shortcut: 'Del',
        danger: true,
        onSelect: () => onDeleteFolder(folder.id),
      },
    ];
    setContextMenu({ x, y, header: folder.name, targetId: `folder:${folder.id}`, items });
  };

  const openItemContextMenu = (item: CabinetItem, x: number, y: number) => {
    const title = item.title || 'Untitled';
    const items: ContextMenuItem[] = [
      {
        id: 'open',
        label: 'Open',
        shortcut: 'Enter',
        onSelect: () => onOpenItem(item),
      },
      {
        id: 'cut',
        label: 'Cut',
        shortcut: 'Ctrl+X',
        separatorBefore: true,
        onSelect: () => onCutEntry('item', item.id, title),
      },
      {
        id: 'copy',
        label: 'Copy',
        shortcut: 'Ctrl+C',
        onSelect: () => onCopyEntry('item', item.id, title),
      },
      {
        id: 'rename',
        label: 'Rename',
        shortcut: 'F2',
        separatorBefore: true,
        onSelect: () => startRenaming('item', item.id, title),
      },
      {
        id: 'delete',
        label: 'Delete',
        shortcut: 'Del',
        danger: true,
        onSelect: () => onDeleteItem(item.id),
      },
    ];
    setContextMenu({ x, y, header: title, targetId: `item:${item.id}`, items });
  };

  const openBackgroundContextMenu = (e: MouseEvent) => {
    if (isSearching || !drawer) return;
    e.preventDefault();
    const targetFolderId = currentFolder?.id ?? null;
    const canPasteHere = canPasteInto(drawer.id, targetFolderId);

    const items: ContextMenuItem[] = [
      {
        id: 'new-folder',
        label: 'New Folder',
        onSelect: () => {
          setIsCreatingFolder(true);
          setNewFolderName('');
        },
      },
      {
        id: 'new-item',
        label: 'New Item',
        onSelect: onCreateBlankItemHere,
      },
      {
        id: 'paste',
        label: clipboard ? `Paste "${clipboard.label}"` : 'Paste',
        shortcut: 'Ctrl+V',
        separatorBefore: true,
        disabled: !canPasteHere,
        onSelect: () => onPasteInto(drawer.id, targetFolderId),
      },
    ];

    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: currentFolder ? currentFolder.name : drawer.label,
      items,
    });
  };

  const displayFolders = isSearching ? matchingFolders : childFolders;
  const displayItems = isSearching ? matchingItems : childItems;
  const isEmpty = displayFolders.length === 0 && displayItems.length === 0 && !isCreatingFolder;
  const canPasteCurrent =
    !isSearching && drawer !== null && canPasteInto(drawer.id, currentFolder?.id ?? null);

  return (
    <main
      className="animate-folio flex-1 overflow-y-auto bg-cabinet"
      onContextMenu={openBackgroundContextMenu}
    >
      <div className="mx-auto max-w-[1220px] px-2.5 py-2.5 sm:px-6 sm:py-5 md:py-7">
        <div className="border border-rule-strong bg-folio">
          {/* Explorer Address & Action Toolbar */}
          <div className="flex flex-col gap-2 border-b border-rule px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 sm:px-5 sm:py-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={onBackToCabinet}
                title="Back to Cabinet"
                aria-label="Back to Cabinet"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 border border-rule bg-drawer px-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink sm:h-8.5 sm:px-2.5"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">Cabinet</span>
              </button>

              {!isSearching && currentFolder && (
                <button
                  type="button"
                  onClick={handleGoUp}
                  title="Up one folder"
                  aria-label="Up one folder"
                  className="inline-flex h-8 shrink-0 items-center gap-1 border border-rule bg-drawer px-2 font-mono text-[10.5px] tracking-[0.08em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink sm:h-8.5 sm:px-2.5"
                >
                  <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.7} />
                  <span className="hidden sm:inline">Up</span>
                </button>
              )}

              {/* Address Path Bar */}
              <div className="flex h-8 min-w-0 flex-1 items-center overflow-x-auto border border-rule bg-drawer/65 px-2.5 font-mono text-[10.5px] whitespace-nowrap sm:h-8.5 sm:px-3 sm:text-[11px]">
                {isSearching ? (
                  <div className="flex w-full items-center justify-between gap-3">
                    <span className="truncate text-ink-secondary">
                      Search: <strong className="font-medium text-ink">{searchQuery.trim()}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={onClearSearch}
                      className="shrink-0 text-[10px] tracking-[0.1em] text-sienna uppercase hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                ) : drawer ? (
                  <nav aria-label="Folder path" className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onBackToCabinet}
                      className="text-ink-muted hover:text-ink"
                    >
                      Cabinet
                    </button>
                    <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" strokeWidth={1.6} />
                    <button
                      type="button"
                      onClick={() => onOpenFolder(drawer.id, null)}
                      className={`tracking-[0.08em] uppercase transition-colors ${
                        folderPath.length === 0
                          ? 'font-medium text-sienna'
                          : 'text-ink-secondary hover:text-sienna'
                      }`}
                    >
                      {drawer.code} {drawer.label}
                    </button>
                    {folderPath.map((folder, index) => {
                      const isCurrent = index === folderPath.length - 1;
                      return (
                        <span key={folder.id} className="inline-flex items-center gap-1.5">
                          <ChevronRight
                            className="h-3 w-3 shrink-0 text-ink-muted"
                            strokeWidth={1.6}
                          />
                          <button
                            type="button"
                            onClick={() => onOpenFolder(drawer.id, folder.id)}
                            className={`transition-colors ${
                              isCurrent
                                ? 'font-medium text-ink'
                                : 'text-ink-secondary hover:text-sienna'
                            }`}
                          >
                            {folder.name}
                          </button>
                        </span>
                      );
                    })}
                  </nav>
                ) : null}
              </div>
            </div>

            {!isSearching && drawer && (
              <div className="grid grid-cols-2 gap-1.5 sm:flex sm:shrink-0 sm:items-center sm:gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsCreatingFolder(true);
                    setNewFolderName('');
                  }}
                  className="inline-flex h-8 items-center justify-center gap-1.5 border border-rule-strong bg-drawer px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer-hover sm:h-8.5 sm:px-3 sm:text-[10.5px]"
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.7} />
                  New Folder
                </button>
                <button
                  type="button"
                  onClick={onCreateBlankItemHere}
                  className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[2px] bg-ink px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-folio uppercase transition-colors hover:bg-[#2E2B26] sm:h-8.5 sm:px-3 sm:text-[10.5px]"
                >
                  <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                  New Item
                </button>
              </div>
            )}
          </div>

          {/* Active Clipboard Bar (only shown while an item or folder is cut/copied) */}
          {clipboard && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule bg-sienna-soft/55 px-3 py-1.5 font-mono text-[10.5px] sm:px-6 sm:py-2 sm:text-[11px]">
              <div className="flex min-w-0 items-center gap-2">
                <span className="border border-sienna/40 bg-folio px-1.5 py-0.5 text-[9px] font-medium tracking-[0.12em] text-sienna uppercase sm:text-[9.5px]">
                  {clipboard.mode}
                </span>
                <span className="truncate text-ink">{clipboard.label}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {canPasteCurrent && drawer && (
                  <button
                    type="button"
                    onClick={() => onPasteInto(drawer.id, currentFolder?.id ?? null)}
                    className="border border-ink bg-ink px-2.5 py-0.5 text-[10px] tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
                  >
                    Paste Here
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClearClipboard}
                  className="text-[10px] tracking-[0.08em] text-ink-secondary uppercase underline underline-offset-4 hover:text-ink"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Current Location Heading */}
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule bg-folio px-3 py-2.5 sm:px-6 sm:py-4">
            <div className="min-w-0">
              <h1 className="truncate font-serif text-[20px] leading-tight font-medium tracking-[-0.01em] text-ink sm:text-[30px]">
                {isSearching
                  ? 'Search Results'
                  : currentFolder
                    ? currentFolder.name
                    : drawer
                      ? drawer.label
                      : 'Cabinet'}
              </h1>
              {!isSearching && !currentFolder && drawer?.subtitle && (
                <p className="mt-0.5 truncate text-[12px] text-ink-muted sm:text-[13px]">
                  {drawer.subtitle}
                </p>
              )}
            </div>

            <span className="shrink-0 font-mono text-[9.5px] tracking-[0.1em] text-ink-muted uppercase tabular-nums sm:text-[10.5px] sm:tracking-[0.12em]">
              {displayFolders.length} {displayFolders.length === 1 ? 'Folder' : 'Folders'} ·{' '}
              {displayItems.length} {displayItems.length === 1 ? 'Item' : 'Items'}
            </span>
          </div>

          {/* Pure 4-Column Explorer Header (No Action Icons Column) */}
          <div className="hidden grid-cols-[minmax(0,1fr)_96px_200px_110px] items-center gap-4 border-b border-rule bg-drawer/75 px-5 py-2 font-mono text-[10px] font-medium tracking-[0.14em] text-ink-muted uppercase sm:grid sm:px-6">
            <span>Name</span>
            <span>Type</span>
            <span>{isSearching ? 'Location' : 'Contents'}</span>
            <span className="text-right">Modified</span>
          </div>

          {/* Directory Rows */}
          <div className="divide-y divide-rule/85">
            {/* Inline New Folder Row */}
            {isCreatingFolder && !isSearching && (
              <form
                onSubmit={handleNewFolderSubmit}
                onContextMenu={(e) => e.stopPropagation()}
                className="flex flex-wrap items-center gap-2.5 bg-sienna-soft/35 px-4 py-3 sm:px-6"
              >
                <Folder className="h-4 w-4 shrink-0 text-sienna" strokeWidth={1.7} />
                <input
                  type="text"
                  autoFocus
                  required
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="Folder name"
                  className="h-8.5 min-w-[180px] flex-1 rounded-[2px] border border-ink bg-folio px-2.5 text-[13.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                />
                <div className="flex items-center gap-1.5">
                  <button
                    type="submit"
                    className="inline-flex h-8.5 items-center gap-1 rounded-[2px] bg-ink px-3 font-mono text-[10px] tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
                  >
                    <Check className="h-3.5 w-3.5" strokeWidth={1.9} />
                    Create
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsCreatingFolder(false);
                      setNewFolderName('');
                    }}
                    aria-label="Cancel folder creation"
                    className="inline-flex h-8.5 items-center border border-rule bg-folio px-2 text-ink-secondary hover:border-ink hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={1.7} />
                  </button>
                </div>
              </form>
            )}

            {/* Folder Rows */}
            {displayFolders.map((folder) => {
              const isRenaming =
                renamingTarget?.kind === 'folder' && renamingTarget.id === folder.id;
              const isCut =
                clipboard?.mode === 'cut' &&
                clipboard.kind === 'folder' &&
                clipboard.id === folder.id;
              const isContextActive = contextMenu?.targetId === `folder:${folder.id}`;
              const infoText = isSearching
                ? buildLocationPath(folder.drawerId, folder.parentFolderId, drawers, allFolders)
                : countDirectContents(folder.id, allFolders, allItems);

              if (isRenaming) {
                return (
                  <form
                    key={folder.id}
                    onSubmit={commitRename}
                    onContextMenu={(e) => e.stopPropagation()}
                    className="flex items-center gap-2.5 bg-drawer/70 px-4 py-2.5 sm:px-6"
                  >
                    <Folder className="h-4 w-4 shrink-0 text-sienna" strokeWidth={1.7} />
                    <input
                      type="text"
                      autoFocus
                      required
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setRenamingTarget(null);
                      }}
                      placeholder="Folder name"
                      className="h-8.5 min-w-0 flex-1 rounded-[2px] border border-ink bg-folio px-2.5 text-[13.5px] text-ink focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="h-8.5 rounded-[2px] bg-ink px-3 font-mono text-[10px] tracking-[0.08em] text-folio uppercase"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingTarget(null)}
                      className="h-8.5 border border-rule bg-folio px-2.5 font-mono text-[10px] uppercase text-ink-secondary hover:border-ink"
                    >
                      Cancel
                    </button>
                  </form>
                );
              }

              return (
                <div
                  key={folder.id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openFolderContextMenu(folder, e.clientX, e.clientY);
                  }}
                  {...makeTouchHandlers((x, y) => openFolderContextMenu(folder, x, y))}
                  className={`flex items-stretch transition-colors hover:bg-drawer/65 ${
                    isContextActive
                      ? 'bg-drawer ring-1 ring-inset ring-sienna/45'
                      : isCut
                        ? 'bg-folio opacity-50'
                        : 'bg-folio'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onOpenFolder(folder.drawerId, folder.id)}
                    className="group grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] items-center gap-3 px-3 py-2 text-left focus:bg-drawer/65 focus:outline-none sm:grid-cols-[minmax(0,1fr)_96px_200px_110px] sm:gap-4 sm:px-6 sm:py-3"
                  >
                    <span className="flex min-w-0 items-center gap-2.5 sm:gap-3">
                      <Folder
                        className="h-4 w-4 shrink-0 text-sienna transition-transform group-hover:scale-105"
                        strokeWidth={1.7}
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-[13.5px] font-medium text-ink group-hover:text-sienna sm:text-[14px]">
                          {folder.name}
                        </span>
                        <span className="block truncate font-mono text-[10px] text-ink-muted sm:hidden">
                          {infoText}
                        </span>
                      </span>
                    </span>

                    <span className="hidden font-mono text-[11px] text-ink-muted sm:inline">
                      Folder
                    </span>

                    <span className="hidden truncate font-mono text-[11px] text-ink-secondary tabular-nums sm:inline">
                      {infoText}
                    </span>

                    <span className="hidden text-right font-mono text-[11px] text-ink-muted tabular-nums sm:inline">
                      {folder.updatedAt}
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-label={`Options for folder ${folder.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openFolderContextMenu(folder, rect.right, rect.bottom);
                    }}
                    className="flex shrink-0 items-center px-2.5 text-ink-muted hover:text-ink sm:hidden"
                  >
                    <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                  </button>
                </div>
              );
            })}

            {/* Item Rows */}
            {displayItems.map((item) => {
              const isRenaming =
                renamingTarget?.kind === 'item' && renamingTarget.id === item.id;
              const isCut =
                clipboard?.mode === 'cut' &&
                clipboard.kind === 'item' &&
                clipboard.id === item.id;
              const isContextActive = contextMenu?.targetId === `item:${item.id}`;
              const infoText = isSearching
                ? buildLocationPath(item.drawerId, item.folderId, drawers, allFolders)
                : item.blockCount === 0
                  ? 'Blank'
                  : `${item.blockCount} ${item.blockCount === 1 ? 'entry' : 'entries'}`;

              if (isRenaming) {
                return (
                  <form
                    key={item.id}
                    onSubmit={commitRename}
                    onContextMenu={(e) => e.stopPropagation()}
                    className="flex items-center gap-2.5 bg-drawer/70 px-4 py-2.5 sm:px-6"
                  >
                    <FileText className="h-4 w-4 shrink-0 text-ink-secondary" strokeWidth={1.6} />
                    <input
                      type="text"
                      autoFocus
                      required
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setRenamingTarget(null);
                      }}
                      placeholder="Title"
                      className="h-8.5 min-w-0 flex-1 rounded-[2px] border border-ink bg-folio px-2.5 text-[13.5px] text-ink focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="h-8.5 rounded-[2px] bg-ink px-3 font-mono text-[10px] tracking-[0.08em] text-folio uppercase"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingTarget(null)}
                      className="h-8.5 border border-rule bg-folio px-2.5 font-mono text-[10px] uppercase text-ink-secondary hover:border-ink"
                    >
                      Cancel
                    </button>
                  </form>
                );
              }

              return (
                <div
                  key={item.id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openItemContextMenu(item, e.clientX, e.clientY);
                  }}
                  {...makeTouchHandlers((x, y) => openItemContextMenu(item, x, y))}
                  className={`flex items-stretch transition-colors hover:bg-drawer/65 ${
                    isContextActive
                      ? 'bg-drawer ring-1 ring-inset ring-sienna/45'
                      : isCut
                        ? 'bg-folio opacity-50'
                        : 'bg-folio'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onOpenItem(item)}
                    className="group grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] items-center gap-3 px-3 py-2 text-left focus:bg-drawer/65 focus:outline-none sm:grid-cols-[minmax(0,1fr)_96px_200px_110px] sm:gap-4 sm:px-6 sm:py-3"
                  >
                    <span className="flex min-w-0 items-center gap-2.5 sm:gap-3">
                      <FileText
                        className="h-4 w-4 shrink-0 text-ink-secondary group-hover:text-ink"
                        strokeWidth={1.55}
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-[13.5px] text-ink group-hover:text-sienna sm:text-[14px]">
                          {item.title || 'Untitled'}
                        </span>
                        <span className="block truncate font-mono text-[10px] text-ink-muted sm:hidden">
                          {infoText}
                        </span>
                      </span>
                    </span>

                    <span className="hidden font-mono text-[11px] text-ink-muted sm:inline">
                      Item
                    </span>

                    <span className="hidden truncate font-mono text-[11px] text-ink-secondary tabular-nums sm:inline">
                      {infoText}
                    </span>

                    <span className="hidden text-right font-mono text-[11px] text-ink-muted tabular-nums sm:inline">
                      {item.updatedAt}
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-label={`Options for ${item.title || 'Untitled'}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openItemContextMenu(item, rect.right, rect.bottom);
                    }}
                    className="flex shrink-0 items-center px-2.5 text-ink-muted hover:text-ink sm:hidden"
                  >
                    <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                  </button>
                </div>
              );
            })}

            {/* Empty State */}
            {isEmpty && (
              <div className="px-4 py-10 text-center sm:px-6 sm:py-16">
                <p className="font-serif text-[18px] text-ink sm:text-[20px]">
                  {isSearching ? 'No matching folders or items' : 'Empty'}
                </p>
                <p className="mt-1 text-[12.5px] text-ink-muted sm:mt-1.5 sm:text-[13px]">
                  {isSearching
                    ? `Nothing matched "${searchQuery.trim()}".`
                    : 'Use the toolbar above to create a folder or item.'}
                </p>

                {isSearching ? (
                  <button
                    type="button"
                    onClick={onClearSearch}
                    className="mt-4 border border-rule-strong bg-drawer px-3.5 py-1.5 font-mono text-[10.5px] tracking-[0.08em] text-ink uppercase hover:border-ink"
                  >
                    Clear Search
                  </button>
                ) : (
                  <div className="mt-5 flex items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => setIsCreatingFolder(true)}
                      className="inline-flex items-center gap-1.5 border border-rule-strong bg-drawer px-3.5 py-2 font-mono text-[10.5px] tracking-[0.08em] text-ink uppercase hover:border-ink"
                    >
                      <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.7} />
                      New Folder
                    </button>
                    <button
                      type="button"
                      onClick={onCreateBlankItemHere}
                      className="inline-flex items-center gap-1.5 rounded-[2px] bg-ink px-3.5 py-2 font-mono text-[10.5px] tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
                    >
                      <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                      New Item
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Quiet Explorer Status Footer */}
          {!isSearching && (
            <div className="flex items-center justify-between border-t border-rule bg-drawer/45 px-3 py-1.5 font-mono text-[9.5px] text-ink-muted sm:px-6 sm:py-2 sm:text-[10px]">
              <span>
                <span className="sm:hidden">Tap ⋮ or hold a row for options</span>
                <span className="hidden sm:inline">
                  Right-click any row or empty space for options
                </span>
              </span>
              <span className="tabular-nums">
                {displayFolders.length + displayItems.length}{' '}
                {displayFolders.length + displayItems.length === 1 ? 'object' : 'objects'}
              </span>
            </div>
          )}
        </div>
      </div>

      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </main>
  );
}
