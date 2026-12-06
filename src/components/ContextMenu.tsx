import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  header?: string;
  targetId?: string;
  items: ContextMenuItem[];
}

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

/**
 * Viewport-portaled archival context menu.
 * - Renders into document.body at z-[9999] so it is never clipped by overflow containers
 *   or covered by sticky headers / transformed ancestors.
 * - Flips quadrant cleanly (right -> left, down -> up) around the pointer with a small
 *   offset so it stays convenient without awkwardly covering the clicked target.
 * - Caps height on short screens with internal scroll and supports ArrowUp/Down + Escape.
 */
export function ContextMenu({ menu, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
    ready: boolean;
  }>({ left: 0, top: 0, ready: false });

  useLayoutEffect(() => {
    if (!menu) {
      setPosition({ left: 0, top: 0, ready: false });
      return;
    }

    const el = menuRef.current;
    if (!el) return;

    const pad = 10;
    const cursorOffset = 4;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = el.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;

    // Horizontal: prefer opening to the right of cursor; flip left if it would clip
    let left = menu.x + cursorOffset;
    if (left + width > vw - pad) {
      const flippedLeft = menu.x - cursorOffset - width;
      left = flippedLeft >= pad ? flippedLeft : Math.max(pad, vw - width - pad);
    }

    // Vertical: prefer opening below cursor; flip above if it would clip
    let top = menu.y + cursorOffset;
    if (top + height > vh - pad) {
      const flippedTop = menu.y - cursorOffset - height;
      top = flippedTop >= pad ? flippedTop : Math.max(pad, vh - height - pad);
    }

    setPosition({ left, top, ready: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        // Ignore right-click outside because the new target's onContextMenu will seamlessly reposition it
        if (e.button === 2) return;
        onClose();
      }
    };

    const handleTouchOutside = (e: TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const el = menuRef.current;
        if (!el) return;
        const buttons = Array.from(
          el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        );
        if (buttons.length === 0) return;
        const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIndex =
          currentIndex === -1
            ? delta > 0
              ? 0
              : buttons.length - 1
            : (currentIndex + delta + buttons.length) % buttons.length;
        buttons[nextIndex]?.focus();
      }
    };

    const handleScroll = (e: Event) => {
      // Allow scrolling inside the menu itself on very short viewports
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      onClose();
    };

    const handleContextMenuOutside = (e: MouseEvent) => {
      if (!e.defaultPrevented) {
        onClose();
      }
    };

    const handleResize = () => onClose();

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('contextmenu', handleContextMenuOutside);
    window.addEventListener('touchstart', handleTouchOutside, { passive: true });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScroll, true);

    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('contextmenu', handleContextMenuOutside);
      window.removeEventListener('touchstart', handleTouchOutside);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
        visibility: position.ready ? 'visible' : 'hidden',
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[9999] max-h-[calc(100dvh-20px)] min-w-[216px] max-w-[min(272px,calc(100vw-20px))] overflow-y-auto rounded-[2px] border border-rule-strong bg-folio py-1 shadow-[0_14px_34px_rgba(23,22,20,0.16)]"
    >
      {menu.header && (
        <div className="truncate border-b border-rule bg-drawer/55 px-3 py-1.5 font-mono text-[9.5px] tracking-[0.14em] text-ink-muted uppercase">
          {menu.header}
        </div>
      )}

      {menu.items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore && <div className="my-1 h-px bg-rule" role="separator" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return;
              item.onSelect();
              onClose();
            }}
            className={`flex w-full items-center justify-between gap-4 px-3 py-2 text-left text-[12.5px] transition-colors focus:outline-none ${
              item.disabled
                ? 'cursor-not-allowed text-ink-muted/50'
                : item.danger
                  ? 'text-sienna hover:bg-sienna-soft/80 focus:bg-sienna-soft/80'
                  : 'text-ink hover:bg-drawer focus:bg-drawer'
            }`}
          >
            <span className="truncate">{item.label}</span>
            {item.shortcut && (
              <span
                className={`shrink-0 font-mono text-[10px] ${
                  item.disabled ? 'text-ink-muted/40' : 'text-ink-muted'
                }`}
              >
                {item.shortcut}
              </span>
            )}
          </button>
        </div>
      ))}
    </div>,
    document.body
  );
}
