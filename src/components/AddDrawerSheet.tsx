import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { DrawerDefinition } from '../types/armarium';

interface AddDrawerSheetProps {
  isOpen: boolean;
  nextDrawerCode: string;
  onClose: () => void;
  onCreateDrawer: (drawer: DrawerDefinition) => void;
}

export function AddDrawerSheet({
  isOpen,
  nextDrawerCode,
  onClose,
  onCreateDrawer,
}: AddDrawerSheetProps) {
  const [name, setName] = useState('');
  const [subtitle, setSubtitle] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;

    const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    onCreateDrawer({
      id: `${slug || 'drawer'}-${Date.now().toString(36)}`,
      code: nextDrawerCode,
      label: cleanName.toUpperCase(),
      subtitle: subtitle.trim() || undefined,
    });

    setName('');
    setSubtitle('');
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[9000] flex justify-end bg-ink/25 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-drawer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="animate-sheet flex h-full w-full max-w-[440px] flex-col border-l border-rule-strong bg-folio shadow-2xl">
        <div className="flex items-center justify-between border-b border-rule-strong bg-drawer px-4 py-3 sm:px-6 sm:py-4">
          <div>
            <p className="font-mono text-[10px] tracking-[0.18em] text-sienna uppercase">
              Drawer {nextDrawerCode}
            </p>
            <h2
              id="add-drawer-title"
              className="mt-0.5 font-serif text-[20px] font-medium text-ink sm:text-[22px]"
            >
              New Drawer
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            className="border border-rule bg-folio p-1.5 text-ink-secondary transition-colors hover:border-ink hover:text-ink"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:space-y-5 sm:px-6 sm:py-6">
            <div>
              <label
                htmlFor="drawer-name"
                className="block font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase"
              >
                Drawer Name *
              </label>
              <input
                id="drawer-name"
                type="text"
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Drawer name"
                className="mt-1.5 block h-10 w-full rounded-[2px] border border-rule bg-folio px-3 text-[13.5px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="drawer-subtitle"
                className="block font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase"
              >
                Description (Optional)
              </label>
              <input
                id="drawer-subtitle"
                type="text"
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                placeholder="Short description"
                className="mt-1.5 block h-10 w-full rounded-[2px] border border-rule bg-folio px-3 text-[13px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-rule-strong bg-drawer px-4 py-3 sm:px-6 sm:py-4">
            <span className="font-mono text-[10px] tracking-[0.12em] text-ink-muted uppercase">
              Drawer {nextDrawerCode}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="border border-rule bg-folio px-3.5 py-2 text-[12px] text-ink-secondary hover:border-ink hover:text-ink"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-[2px] bg-ink px-4 py-2 text-[12px] font-medium tracking-[0.04em] text-folio hover:bg-[#2E2B26]"
              >
                Create Drawer
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
