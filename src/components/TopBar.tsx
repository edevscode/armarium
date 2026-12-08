import { useEffect, useRef } from 'react';
import { Lock, Search, Settings, X } from 'lucide-react';
import { ArmariumMark } from './ArmariumMark';

interface TopBarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onBrandClick: () => void;
  onOpenSettings: () => void;
  onLockCabinet: () => void;
}

export function TopBar({
  searchQuery,
  onSearchChange,
  onBrandClick,
  onOpenSettings,
  onLockCabinet,
}: TopBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if (event.key === '/' && !isEditing) {
        event.preventDefault();
        inputRef.current?.focus();
      } else if (event.key === 'Escape' && document.activeElement === inputRef.current) {
        onSearchChange('');
        inputRef.current?.blur();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onSearchChange]);

  return (
    <header className="sticky top-0 z-30 border-b border-rule-strong bg-folio">
      <div className="mx-auto flex h-12 items-center justify-between gap-2 px-3 sm:h-14 sm:gap-3 sm:px-4 md:px-6">
        {/* Left: Brand */}
        <div className="flex min-w-0 items-center">
          <button
            type="button"
            onClick={onBrandClick}
            className="group flex shrink-0 items-center gap-2 text-left focus:outline-none sm:gap-2.5"
            title="Return to Cabinet"
          >
            <ArmariumMark className="h-[18px] w-[18px] shrink-0 text-ink transition-transform duration-150 group-hover:scale-[1.03] sm:h-[20px] sm:w-[20px]" />
            <span className="text-[12px] font-semibold tracking-[0.14em] text-ink sm:text-[13px] sm:tracking-[0.24em]">
              ARMARIUM
            </span>
          </button>
        </div>

        {/* Right: Global Search + Lock */}
        <div className="flex flex-1 items-center justify-end gap-1.5 sm:gap-2.5 md:gap-3">
          <div className="relative w-full max-w-[200px] sm:max-w-[320px] md:max-w-[380px]">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted sm:left-3"
              strokeWidth={1.6}
            />
            <input
              ref={inputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search..."
              aria-label="Search folders and items across the cabinet"
              className="h-8 w-full rounded-[2px] border border-rule bg-drawer pr-7 pl-7.5 text-[12.5px] text-ink placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none sm:h-9 sm:pr-8 sm:pl-8.5 sm:text-[13px]"
            />
            {searchQuery ? (
              <button
                type="button"
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
                className="absolute top-1/2 right-1.5 -translate-y-1/2 p-1 text-ink-muted hover:text-ink sm:right-2"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 border border-rule bg-folio px-1.5 py-0.5 font-mono text-[10px] leading-none text-ink-muted sm:inline-block">
                /
              </kbd>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenSettings}
            title="Vault settings & auto-lock"
            aria-label="Vault settings"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-[2px] border border-rule bg-drawer px-2 text-ink-secondary transition-colors hover:border-ink hover:text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:h-9 sm:px-2.5"
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>

          <button
            type="button"
            onClick={onLockCabinet}
            title="Lock vault"
            aria-label="Lock vault"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[2px] border border-rule bg-drawer px-2 text-[12px] text-ink-secondary transition-colors hover:border-ink hover:text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:h-9 sm:px-2.5"
          >
            <Lock className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span className="hidden md:inline">Lock</span>
          </button>
        </div>
      </div>
    </header>
  );
}
