import { useRef, useState, type FormEvent, type MouseEvent, type TouchEvent } from 'react';
import { ArrowUpRight, Folder, MoreVertical, Plus } from 'lucide-react';
import type {
  CabinetFolder,
  CabinetItem,
  DrawerDefinition,
  DrawerId,
  ExplorerClipboard,
} from '../types/armarium';
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from './ContextMenu';

interface CabinetOverviewProps {
  drawers: DrawerDefinition[];
  folders: CabinetFolder[];
  items: CabinetItem[];
  lastVisitedDrawerId: DrawerId | null;
  clipboard: ExplorerClipboard | null;
  onOpenDrawer: (drawerId: DrawerId) => void;
  onOpenFolder: (drawerId: DrawerId, folderId: string) => void;
  onOpenItem: (drawerId: DrawerId, folderId: string | null, itemId: string) => void;
  onOpenAddDrawer: () => void;
  onRenameDrawer: (drawerId: DrawerId, nextLabel: string) => void;
  onDeleteDrawer: (drawerId: DrawerId) => void;
  onPasteIntoDrawer: (drawerId: DrawerId) => void;
  onClearClipboard: () => void;
}

export function CabinetOverview({
  drawers,
  folders,
  items,
  lastVisitedDrawerId,
  clipboard,
  onOpenDrawer,
  onOpenFolder,
  onOpenItem,
  onOpenAddDrawer,
  onRenameDrawer,
  onDeleteDrawer,
  onPasteIntoDrawer,
  onClearClipboard,
}: CabinetOverviewProps) {
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [renamingDrawerId, setRenamingDrawerId] = useState<DrawerId | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const longPressTimer = useRef<number | null>(null);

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

  const openDrawerMenu = (drawer: DrawerDefinition, x: number, y: number) => {
    const menuItems: ContextMenuItem[] = [
      {
        id: 'open-drawer',
        label: 'Open Drawer',
        shortcut: 'Enter',
        onSelect: () => onOpenDrawer(drawer.id),
      },
      {
        id: 'paste-drawer',
        label: clipboard ? `Paste "${clipboard.label}" inside` : 'Paste inside',
        shortcut: 'Ctrl+V',
        separatorBefore: true,
        disabled: !clipboard,
        onSelect: () => onPasteIntoDrawer(drawer.id),
      },
      {
        id: 'rename-drawer',
        label: 'Rename Drawer',
        shortcut: 'F2',
        separatorBefore: true,
        onSelect: () => {
          setRenamingDrawerId(drawer.id);
          setRenameValue(drawer.label);
        },
      },
      {
        id: 'delete-drawer',
        label: 'Delete Drawer',
        shortcut: 'Del',
        danger: true,
        disabled: drawers.length <= 1,
        onSelect: () => onDeleteDrawer(drawer.id),
      },
    ];

    setContextMenu({
      x,
      y,
      header: `Drawer ${drawer.code} · ${drawer.label}`,
      targetId: `drawer:${drawer.id}`,
      items: menuItems,
    });
  };

  const openBackgroundMenu = (e: MouseEvent) => {
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: 'Cabinet',
      items: [
        {
          id: 'new-drawer',
          label: 'New Drawer',
          onSelect: onOpenAddDrawer,
        },
      ],
    });
  };

  const commitRename = (e: FormEvent, drawerId: DrawerId) => {
    e.preventDefault();
    if (renameValue.trim()) {
      onRenameDrawer(drawerId, renameValue.trim());
    }
    setRenamingDrawerId(null);
    setRenameValue('');
  };

  return (
    <main
      className="animate-folio flex-1 overflow-y-auto bg-cabinet"
      onContextMenu={openBackgroundMenu}
    >
      <div className="mx-auto max-w-[1320px] px-3 py-3.5 sm:px-6 sm:py-6 md:py-10">
        {/* Archival Title Band */}
        <div className="mb-3.5 flex items-end justify-between gap-2 border-b border-rule-strong pb-3 sm:mb-6 sm:gap-4 sm:pb-5">
          <div className="min-w-0">
            <p className="font-mono text-[10px] tracking-[0.14em] text-ink-muted uppercase sm:text-[11px] sm:tracking-[0.18em]">
              <span className="hidden sm:inline">Personal Digital Archive · </span>
              {String(drawers.length).padStart(2, '0')} Drawers
              <span className="sm:hidden"> · {items.length} Items</span>
            </p>
            <h1 className="mt-0.5 font-serif text-[22px] leading-tight font-medium tracking-[-0.01em] text-ink sm:mt-1 sm:text-[36px]">
              The Cabinet
            </h1>
          </div>

          <div className="flex shrink-0 flex-col items-end gap-3">
            <p className="hidden max-w-md text-right text-[13px] leading-relaxed text-ink-secondary sm:block">
              Open any drawer to browse folders and items. Right-click a drawer to rename, paste, or
              delete.
            </p>
            <button
              type="button"
              onClick={onOpenAddDrawer}
              className="inline-flex items-center gap-1 border border-rule-strong bg-folio px-2.5 py-1.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:gap-1.5 sm:px-3 sm:text-[10.5px] sm:tracking-[0.1em]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.8} />
              <span>New Drawer</span>
            </button>
          </div>
        </div>

        {/* Active Clipboard Indicator (lets you carry Cut/Copy across drawers) */}
        {clipboard && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border border-sienna/35 bg-sienna-soft/55 px-3 py-1.5 font-mono text-[10.5px] sm:mb-4 sm:px-4 sm:py-2 sm:text-[11px]">
            <div className="flex min-w-0 items-center gap-2">
              <span className="border border-sienna/40 bg-folio px-1.5 py-0.5 text-[9.5px] font-medium tracking-[0.12em] text-sienna uppercase">
                {clipboard.mode}
              </span>
              <span className="truncate text-ink">
                {clipboard.label}
                <span className="hidden sm:inline"> — right-click a drawer or open one to paste</span>
              </span>
            </div>
            <button
              type="button"
              onClick={onClearClipboard}
              className="shrink-0 text-[10px] tracking-[0.08em] text-ink-secondary uppercase underline underline-offset-4 hover:text-ink"
            >
              Cancel
            </button>
          </div>
        )}

        {/* Outer Architectural Cabinet Casing */}
        <div className="border border-rule-strong bg-well p-1.5 sm:p-2">
          <div className="grid grid-cols-2 gap-1.5 sm:gap-2 lg:grid-cols-3">
            {drawers.map((drawer) => {
              const drawerItems = items.filter((item) => item.drawerId === drawer.id);
              const rootFolders = folders.filter(
                (f) => f.drawerId === drawer.id && f.parentFolderId === null
              );
              const rootItems = drawerItems.filter((item) => item.folderId === null);
              const wasLastVisited = drawer.id === lastVisitedDrawerId;
              const isContextActive = contextMenu?.targetId === `drawer:${drawer.id}`;
              const isRenaming = renamingDrawerId === drawer.id;

              const previewRows: (
                | { kind: 'folder'; folder: CabinetFolder }
                | { kind: 'item'; item: CabinetItem }
              )[] = [
                ...rootFolders.map((folder) => ({ kind: 'folder' as const, folder })),
                ...rootItems.map((item) => ({ kind: 'item' as const, item })),
              ];
              const shownPreviews = previewRows.slice(0, 4);

              return (
                <section
                  key={drawer.id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openDrawerMenu(drawer, e.clientX, e.clientY);
                  }}
                  {...makeTouchHandlers((x, y) => openDrawerMenu(drawer, x, y))}
                  className={`drawer-fascia group flex flex-col justify-between border transition-colors ${
                    isContextActive
                      ? 'border-sienna bg-folio ring-1 ring-inset ring-sienna/35'
                      : wasLastVisited
                        ? 'border-rule-strong bg-folio'
                        : 'border-rule bg-drawer hover:border-rule-strong hover:bg-drawer-hover'
                  }`}
                >
                  {/* Drawer Fascia Header */}
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => commitRename(e, drawer.id)}
                      onContextMenu={(e) => e.stopPropagation()}
                      className="px-3 py-3 sm:border-b sm:border-rule sm:px-5 sm:pt-5 sm:pb-4"
                    >
                      <span className="font-mono text-[9.5px] tracking-[0.12em] text-sienna uppercase sm:text-[10px] sm:tracking-[0.14em]">
                        Rename {drawer.code}
                      </span>
                      <div className="mt-1.5 flex flex-col gap-1.5 sm:mt-2 sm:flex-row">
                        <input
                          type="text"
                          autoFocus
                          required
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setRenamingDrawerId(null);
                          }}
                          placeholder="Drawer name"
                          className="h-8 min-w-0 flex-1 rounded-[2px] border border-ink bg-folio px-2 text-[12px] font-semibold tracking-[0.08em] text-ink uppercase focus:outline-none sm:h-9 sm:px-2.5 sm:text-[13px] sm:tracking-[0.1em]"
                        />
                        <button
                          type="submit"
                          className="h-8 rounded-[2px] bg-ink px-2.5 font-mono text-[10px] uppercase text-folio sm:h-9 sm:px-3"
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="relative sm:border-b sm:border-rule">
                      <button
                        type="button"
                        onClick={() => onOpenDrawer(drawer.id)}
                        className="block w-full px-3 pt-3 pb-2.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:px-5 sm:pt-5 sm:pb-4"
                      >
                        <div className="flex items-center justify-between gap-1 pr-6 sm:pr-0">
                          <span
                            className={`font-mono text-[10px] font-medium tracking-[0.12em] transition-colors sm:text-[11px] sm:tracking-[0.14em] ${
                              wasLastVisited
                                ? 'text-sienna'
                                : 'text-ink-muted group-hover:text-sienna'
                            }`}
                          >
                            <span className="hidden sm:inline">DRAWER </span>
                            {drawer.code}
                          </span>
                          <span className="border border-rule bg-cabinet/80 px-1.5 py-0.5 font-mono text-[9.5px] text-ink-secondary tabular-nums sm:px-2 sm:text-[10px]">
                            {String(drawerItems.length).padStart(2, '0')}
                            <span className="hidden sm:inline">
                              {' '}
                              {drawerItems.length === 1 ? 'ITEM' : 'ITEMS'}
                            </span>
                          </span>
                        </div>

                        <div className="mt-2 flex items-baseline justify-between gap-1.5 sm:mt-3 sm:gap-2">
                          <h2 className="truncate text-[12.5px] font-semibold tracking-[0.1em] text-ink uppercase sm:text-[15px] sm:tracking-[0.16em]">
                            {drawer.label}
                          </h2>
                          <span className="hidden shrink-0 items-center gap-0.5 font-mono text-[10px] tracking-[0.08em] text-ink-muted uppercase opacity-75 transition-all group-hover:text-sienna group-hover:opacity-100 sm:inline-flex">
                            Open
                            <ArrowUpRight className="h-3 w-3" strokeWidth={1.75} />
                          </span>
                        </div>

                        {drawer.subtitle && (
                          <p className="mt-0.5 truncate text-[11px] leading-snug text-ink-secondary sm:mt-1 sm:text-[12.5px]">
                            {drawer.subtitle}
                          </p>
                        )}

                        {/* Recessed Pull Groove */}
                        <div className="mt-2.5 flex justify-center sm:mt-4">
                          <span
                            className={`block h-[2px] transition-all duration-150 ${
                              wasLastVisited
                                ? 'w-10 bg-sienna sm:w-14'
                                : 'w-8 bg-rule-strong group-hover:w-12 group-hover:bg-sienna sm:w-10 sm:group-hover:w-14'
                            }`}
                          />
                        </div>
                      </button>

                      {/* Compact mobile menu trigger (eliminates relying on long-press on phones) */}
                      <button
                        type="button"
                        aria-label={`Options for ${drawer.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          openDrawerMenu(drawer, rect.right, rect.bottom);
                        }}
                        className="absolute top-2 right-1.5 p-1 text-ink-muted hover:text-ink sm:hidden"
                      >
                        <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </button>
                    </div>
                  )}

                  {/* Indexed Preview Slips (desktop/tablet; hidden on mobile so all drawers fit above the fold) */}
                  <div className="hidden flex-1 bg-folio/60 px-5 py-3 sm:block">
                    {shownPreviews.length > 0 ? (
                      <ul className="divide-y divide-rule/70">
                        {shownPreviews.map((entry) =>
                          entry.kind === 'folder' ? (
                            <li key={entry.folder.id}>
                              <button
                                type="button"
                                onClick={() => onOpenFolder(drawer.id, entry.folder.id)}
                                className="flex w-full items-center justify-between gap-3 py-2 text-left transition-colors hover:text-sienna focus:outline-none"
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <Folder
                                    className="h-3.5 w-3.5 shrink-0 text-sienna/80"
                                    strokeWidth={1.6}
                                  />
                                  <span className="truncate text-[13px] font-medium text-ink hover:text-sienna">
                                    {entry.folder.name}
                                  </span>
                                </span>
                                <span className="shrink-0 font-mono text-[9.5px] tracking-[0.08em] text-ink-muted uppercase">
                                  Folder
                                </span>
                              </button>
                            </li>
                          ) : (
                            <li key={entry.item.id}>
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenItem(drawer.id, entry.item.folderId, entry.item.id)
                                }
                                className="flex w-full items-baseline justify-between gap-3 py-2 text-left transition-colors hover:text-sienna focus:outline-none"
                              >
                                <span className="truncate text-[13px] text-ink hover:text-sienna">
                                  {entry.item.title || 'Untitled'}
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                                  →
                                </span>
                              </button>
                            </li>
                          )
                        )}
                      </ul>
                    ) : (
                      <p className="py-4 text-[12px] text-ink-muted italic">
                        Empty drawer — open to add folders or items.
                      </p>
                    )}

                    {previewRows.length > shownPreviews.length && (
                      <button
                        type="button"
                        onClick={() => onOpenDrawer(drawer.id)}
                        className="mt-1.5 block w-full border-t border-rule/70 pt-2 text-left font-mono text-[10px] tracking-[0.1em] text-ink-muted uppercase hover:text-sienna"
                      >
                        + {previewRows.length - shownPreviews.length} more inside
                      </button>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </div>

        {/* Quiet Archival Colophon */}
        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 font-mono text-[9.5px] tracking-[0.1em] text-ink-muted uppercase sm:mt-6 sm:text-[10px] sm:tracking-[0.12em]">
          <span>ARMARIUM</span>
          <span className="tabular-nums">
            {drawers.length} DRAWERS · {items.length} ITEMS
          </span>
        </footer>
      </div>

      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </main>
  );
}
