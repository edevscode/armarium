import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, Eye, EyeOff, Lock } from 'lucide-react';

const SECRET_AUTO_HIDE_MS = 15_000;
const CLIPBOARD_CLEAR_MS = 30_000;
const OPAQUE_SECRET_MASK = '••••••••••••';

let sensitiveClipboardTimer: number | null = null;
let hasActiveSensitiveCopy = false;

function cancelClipboardTimer() {
  if (sensitiveClipboardTimer !== null) {
    window.clearTimeout(sensitiveClipboardTimer);
    sensitiveClipboardTimer = null;
  }
}

/**
 * Best-effort clear of the OS clipboard when a sensitive secret was previously
 * copied by ARMARIUM. Never retains the copied secret string in memory.
 */
export async function clearSensitiveClipboard(): Promise<void> {
  cancelClipboardTimer();
  if (!hasActiveSensitiveCopy) return;
  hasActiveSensitiveCopy = false;

  if (navigator.clipboard && window.isSecureContext && document.hasFocus()) {
    try {
      await navigator.clipboard.writeText('');
    } catch {
      // Browser may refuse clipboard writes if tab lost focus
    }
  }
}

export async function copyToClipboard(
  text: string,
  options?: { sensitive?: boolean }
): Promise<boolean> {
  const sensitive = Boolean(options?.sensitive);

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      if (sensitive) {
        hasActiveSensitiveCopy = true;
        cancelClipboardTimer();
        sensitiveClipboardTimer = window.setTimeout(() => {
          void clearSensitiveClipboard();
        }, CLIPBOARD_CLEAR_MS);
      }
      return true;
    }
  } catch {
    if (sensitive) {
      // Never inject secrets into a DOM <textarea> fallback
      return false;
    }
  }

  // For sensitive values, refuse insecure DOM fallback completely
  if (sensitive) {
    return false;
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Fully opaque fixed-length mask so neither characters nor exact secret length leak.
 */
export function maskSecret(): string {
  return OPAQUE_SECRET_MASK;
}

interface CopyButtonProps {
  value: string;
  label?: string;
  sensitive?: boolean;
}

export function CopyButton({ value, label = 'Copy', sensitive = false }: CopyButtonProps) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'blocked'>('idle');

  const handleCopy = async () => {
    const ok = await copyToClipboard(value, { sensitive });
    if (ok) {
      setStatus('copied');
      window.setTimeout(() => setStatus('idle'), 1800);
    } else if (sensitive) {
      setStatus('blocked');
      window.setTimeout(() => setStatus('idle'), 2400);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={
        status === 'blocked'
          ? 'Copying secrets requires a secure HTTPS context'
          : sensitive
            ? 'Copy secret (auto-clears in 30s)'
            : 'Copy'
      }
      className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] tracking-[0.06em] uppercase transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:gap-1.5 sm:text-[10.5px] ${
        status === 'copied'
          ? 'border-sage/40 bg-sage/10 text-sage'
          : status === 'blocked'
            ? 'border-sienna/40 bg-sienna-soft/70 text-sienna'
            : 'border-rule bg-folio text-ink-secondary hover:border-ink hover:text-ink'
      }`}
    >
      {status === 'copied' ? (
        <>
          <Check className="h-3 w-3" strokeWidth={2} />
          Copied
        </>
      ) : status === 'blocked' ? (
        'HTTPS Only'
      ) : (
        <>
          <Copy className="h-3 w-3" strokeWidth={1.6} />
          {label}
        </>
      )}
    </button>
  );
}

interface SecretFieldRowProps {
  label: string;
  value: string;
  sensitive?: boolean;
  copyable?: boolean;
  monospace?: boolean;
  trailingAction?: ReactNode;
}

export function SecretFieldRow({
  label,
  value,
  sensitive = false,
  copyable = true,
  monospace = true,
  trailingAction,
}: SecretFieldRowProps) {
  const [revealed, setRevealed] = useState(false);

  // Auto-hide revealed secrets after 15s and immediately when tab loses visibility
  useEffect(() => {
    if (!sensitive || !revealed) return;

    const timer = window.setTimeout(() => {
      setRevealed(false);
    }, SECRET_AUTO_HIDE_MS);

    const handleVisibilityChange = () => {
      if (document.hidden) {
        setRevealed(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [sensitive, revealed]);

  // Reset reveal state if the underlying secret changes
  useEffect(() => {
    setRevealed(false);
  }, [value]);

  const displayValue = sensitive && !revealed ? maskSecret() : value;

  return (
    <div className="flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-4 sm:py-3.5">
      <div className="w-full min-w-0 sm:flex-1">
        <div className="wrap-anywhere font-mono text-[9.5px] tracking-[0.12em] text-ink-muted uppercase sm:text-[10px] sm:tracking-[0.14em]">
          {label}
        </div>
        <div
          className={`mt-0.5 wrap-anywhere text-[12.5px] leading-snug text-ink sm:mt-1 sm:text-[13.5px] ${
            monospace ? 'font-mono' : 'font-sans'
          } ${sensitive && !revealed ? 'tracking-[0.12em] text-ink-secondary select-none' : ''}`}
        >
          {displayValue}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 sm:justify-end">
        <div className="flex items-center gap-1.5">
          {sensitive && (
            <button
              type="button"
              onClick={() => setRevealed((prev) => !prev)}
              className="inline-flex items-center gap-1 border border-rule bg-folio px-2 py-1 font-mono text-[10px] tracking-[0.06em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:gap-1.5 sm:text-[10.5px]"
            >
              {revealed ? (
                <>
                  <EyeOff className="h-3 w-3" strokeWidth={1.6} />
                  Hide
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" strokeWidth={1.6} />
                  Reveal
                </>
              )}
            </button>
          )}
          {copyable && <CopyButton value={value} sensitive={sensitive} />}
        </div>
        {trailingAction}
      </div>
    </div>
  );
}

interface SecretTextBlockProps {
  label: string;
  value: string;
  sensitive?: boolean;
  trailingAction?: ReactNode;
}

export function SecretTextBlock({
  label,
  value,
  sensitive = false,
  trailingAction,
}: SecretTextBlockProps) {
  const [revealed, setRevealed] = useState(false);

  // Auto-hide revealed secret text after 15s and immediately when tab loses visibility
  useEffect(() => {
    if (!sensitive || !revealed) return;

    const timer = window.setTimeout(() => {
      setRevealed(false);
    }, SECRET_AUTO_HIDE_MS);

    const handleVisibilityChange = () => {
      if (document.hidden) {
        setRevealed(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [sensitive, revealed]);

  useEffect(() => {
    setRevealed(false);
  }, [value]);

  const isMasked = sensitive && !revealed;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[9.5px] font-medium tracking-[0.12em] text-ink-muted uppercase sm:text-[10px] sm:tracking-[0.14em]">
            {label || 'Text'}
          </span>
          {sensitive && (
            <span className="inline-flex shrink-0 items-center gap-1 border border-rule-strong bg-drawer px-1.5 py-0.5 font-mono text-[8.5px] tracking-[0.08em] text-ink-secondary uppercase sm:text-[9px]">
              <Lock className="h-2.5 w-2.5" strokeWidth={1.7} />
              Hidden
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {sensitive && (
            <button
              type="button"
              onClick={() => setRevealed((prev) => !prev)}
              className="inline-flex items-center gap-1 border border-rule bg-folio px-2 py-1 font-mono text-[10px] tracking-[0.06em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna sm:gap-1.5 sm:text-[10.5px]"
            >
              {revealed ? (
                <>
                  <EyeOff className="h-3 w-3" strokeWidth={1.6} />
                  Hide
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" strokeWidth={1.6} />
                  Reveal
                </>
              )}
            </button>
          )}
          <CopyButton value={value} sensitive={sensitive} />
          {trailingAction}
        </div>
      </div>

      {isMasked ? (
        <div className="mt-2 select-none font-mono text-[12.5px] tracking-[0.12em] text-ink-secondary sm:mt-2.5 sm:text-[13.5px]">
          {maskSecret()}
        </div>
      ) : (
        <div
          className={`mt-2 min-w-0 max-w-full whitespace-pre-wrap wrap-anywhere [tab-size:4] text-ink sm:mt-2.5 ${
            sensitive
              ? 'font-mono text-[12px] leading-[1.6] sm:text-[12.5px]'
              : 'text-[13px] leading-[1.6] sm:text-[14px] sm:leading-[1.7]'
          }`}
        >
          {value}
        </div>
      )}
    </>
  );
}

interface SpecCellProps {
  label: string;
  value: string;
  monospace?: boolean;
  accent?: 'default' | 'sage' | 'sienna';
}

export function SpecCell({
  label,
  value,
  monospace = false,
  accent = 'default',
}: SpecCellProps) {
  const accentClass =
    accent === 'sage'
      ? 'text-sage font-medium'
      : accent === 'sienna'
        ? 'text-sienna font-medium'
        : 'text-ink';

  return (
    <div className="min-w-0 px-4 py-3">
      <div className="wrap-anywhere font-mono text-[10px] tracking-[0.14em] text-ink-muted uppercase">
        {label}
      </div>
      <div
        className={`mt-1 wrap-anywhere text-[13px] leading-snug ${
          monospace ? 'font-mono' : 'font-sans'
        } ${accentClass}`}
      >
        {value}
      </div>
    </div>
  );
}
