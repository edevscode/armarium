import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export interface ConfirmOptions {
  eyebrow?: string;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
}

export interface ChoiceOptions extends ConfirmOptions {
  secondaryLabel: string;
  secondaryTone?: 'danger' | 'default';
}

export type ChoiceResult = 'confirm' | 'secondary' | 'cancel';

interface DialogContextValue {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  choose: (options: ChoiceOptions) => Promise<ChoiceResult>;
}

const ConfirmContext = createContext<DialogContextValue | null>(null);

export function useConfirm() {
  const ctx = useContext(ConfirmContext);
  if (!ctx) {
    throw new Error('useConfirm must be used within ConfirmProvider');
  }
  return ctx.confirm;
}

export function useDialogChoice() {
  const ctx = useContext(ConfirmContext);
  if (!ctx) {
    throw new Error('useDialogChoice must be used within ConfirmProvider');
  }
  return ctx.choose;
}

interface PendingDialog {
  options: ConfirmOptions & {
    secondaryLabel?: string;
    secondaryTone?: 'danger' | 'default';
  };
  resolve: (result: ChoiceResult) => void;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingDialog | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  const openDialog = useCallback(
    (
      options: ConfirmOptions & {
        secondaryLabel?: string;
        secondaryTone?: 'danger' | 'default';
      }
    ) => {
      return new Promise<ChoiceResult>((resolve) => {
        setPending((prev) => {
          if (prev) prev.resolve('cancel');
          return { options, resolve };
        });
      });
    },
    []
  );

  const confirm = useCallback(
    async (options: ConfirmOptions) => {
      const result = await openDialog(options);
      return result === 'confirm';
    },
    [openDialog]
  );

  const choose = useCallback(
    (options: ChoiceOptions) => openDialog(options),
    [openDialog]
  );

  const handleResolve = useCallback((result: ChoiceResult) => {
    setPending((prev) => {
      if (prev) prev.resolve(result);
      return null;
    });
  }, []);

  // Focus Cancel by default on danger dialogs to prevent accidental Enter destruction
  useEffect(() => {
    if (!pending) return;
    const isDanger = pending.options.tone === 'danger';
    const target = isDanger ? cancelButtonRef.current : confirmButtonRef.current;
    target?.focus();
  }, [pending]);

  useEffect(() => {
    if (!pending) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleResolve('cancel');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pending, handleResolve]);

  const isDanger = pending?.options.tone === 'danger';
  const secondaryDanger = pending?.options.secondaryTone === 'danger';

  return (
    <ConfirmContext.Provider value={{ confirm, choose }}>
      {children}

      {pending &&
        createPortal(
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="armarium-confirm-title"
            aria-describedby="armarium-confirm-desc"
            onClick={(e) => {
              if (e.target === e.currentTarget) handleResolve('cancel');
            }}
            className="fixed inset-0 z-[10000] flex items-center justify-center bg-ink/35 p-4 backdrop-blur-[1px]"
          >
            <div
              className={`animate-folio w-full max-w-[448px] rounded-[2px] border border-rule-strong bg-folio shadow-[0_24px_60px_rgba(23,22,20,0.22)] ${
                isDanger ? 'border-t-2 border-t-sienna' : 'border-t-2 border-t-ink'
              }`}
            >
              {/* Body */}
              <div className="px-4 pt-4 pb-4 sm:px-6 sm:pt-5 sm:pb-6">
                <p
                  className={`font-mono text-[10px] font-medium tracking-[0.18em] uppercase ${
                    isDanger ? 'text-sienna' : 'text-ink-muted'
                  }`}
                >
                  {pending.options.eyebrow ?? (isDanger ? 'Permanent Action' : 'Confirm Action')}
                </p>

                <h2
                  id="armarium-confirm-title"
                  className="mt-1.5 wrap-anywhere font-serif text-[19px] leading-snug font-medium tracking-[-0.01em] text-ink sm:mt-2 sm:text-[23px]"
                >
                  {pending.options.title}
                </h2>

                <p
                  id="armarium-confirm-desc"
                  className="mt-2 wrap-anywhere text-[13px] leading-relaxed text-ink-secondary sm:mt-2.5 sm:text-[13.5px]"
                >
                  {pending.options.description}
                </p>
              </div>

              {/* Footer */}
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-rule bg-drawer px-4 py-3 sm:px-6 sm:py-3.5">
                <button
                  ref={cancelButtonRef}
                  type="button"
                  onClick={() => handleResolve('cancel')}
                  className="rounded-[2px] border border-rule-strong bg-folio px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40"
                >
                  {pending.options.cancelLabel ?? 'Cancel'}
                </button>

                {pending.options.secondaryLabel && (
                  <button
                    type="button"
                    onClick={() => handleResolve('secondary')}
                    className={`rounded-[2px] border px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] uppercase transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 ${
                      secondaryDanger
                        ? 'border-sienna/50 bg-sienna-soft/70 text-sienna hover:border-sienna hover:bg-sienna-soft focus-visible:ring-sienna'
                        : 'border-rule-strong bg-folio text-ink hover:border-ink focus-visible:ring-ink/40'
                    }`}
                  >
                    {pending.options.secondaryLabel}
                  </button>
                )}

                <button
                  ref={confirmButtonRef}
                  type="button"
                  onClick={() => handleResolve('confirm')}
                  className={`rounded-[2px] px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 ${
                    isDanger
                      ? 'bg-sienna hover:bg-[#75321E] focus-visible:ring-sienna'
                      : 'bg-ink hover:bg-[#2E2B26] focus-visible:ring-ink'
                  }`}
                >
                  {pending.options.confirmLabel ?? 'Confirm'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </ConfirmContext.Provider>
  );
}
