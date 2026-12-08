import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Clock, Lock, LogOut, ShieldCheck, Smartphone, X } from 'lucide-react';
import {
  INACTIVITY_PRESETS,
  formatInactivityDuration,
  type InactivityAction,
  type VaultDeviceSettings,
} from '../lib/vaultSettings';

interface VaultSettingsModalProps {
  isOpen: boolean;
  userEmail?: string;
  settings: VaultDeviceSettings;
  storageSupported: boolean;
  deviceKeyPersisted: boolean;
  error?: string | null;
  onUpdateSettings: (next: VaultDeviceSettings) => void;
  onLockNow: () => void;
  onSignOut: () => void;
  onClose: () => void;
}

export function VaultSettingsModal({
  isOpen,
  userEmail,
  settings,
  storageSupported,
  deviceKeyPersisted,
  error = null,
  onUpdateSettings,
  onLockNow,
  onSignOut,
  onClose,
}: VaultSettingsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const setKeepUnlocked = (keepUnlocked: boolean) => {
    onUpdateSettings({ ...settings, keepUnlocked });
  };

  const setTimeoutMs = (inactivityTimeoutMs: number) => {
    onUpdateSettings({ ...settings, inactivityTimeoutMs });
  };

  const setActionOnExpire = (actionOnExpire: InactivityAction) => {
    onUpdateSettings({ ...settings, actionOnExpire });
  };

  const controlsDisabled = !settings.keepUnlocked || !storageSupported;
  const durationLabel = formatInactivityDuration(settings.inactivityTimeoutMs);

  return createPortal(
    <div
      className="fixed inset-0 z-[9100] flex items-center justify-center bg-ink/35 p-3 backdrop-blur-[1px] sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vault-settings-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="animate-folio flex max-h-[calc(100dvh-24px)] w-full max-w-[480px] flex-col border border-rule-strong bg-folio shadow-[0_24px_60px_rgba(23,22,20,0.22)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-rule-strong bg-drawer px-4 py-3 sm:px-6 sm:py-4">
          <div>
            <p className="font-mono text-[9.5px] font-medium tracking-[0.16em] text-sienna uppercase sm:text-[10px]">
              Vault Settings · This Device
            </p>
            <h2
              id="vault-settings-title"
              className="mt-0.5 font-serif text-[20px] leading-snug font-medium text-ink sm:text-[22px]"
            >
              Session &amp; Auto-Lock
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="border border-rule bg-folio p-1.5 text-ink-secondary transition-colors hover:border-ink hover:text-ink"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:space-y-5 sm:px-6 sm:py-5">
          {error && (
            <div
              role="alert"
              className="border border-sienna/40 bg-sienna-soft/70 px-3 py-2 text-[12px] text-sienna"
            >
              {error}
            </div>
          )}

          {/* 1. Keep Vault Unlocked (Trusted Device) */}
          <div className="border border-rule-strong bg-drawer/55 p-3.5 sm:p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Smartphone className="h-3.5 w-3.5 shrink-0 text-ink" strokeWidth={1.65} />
                  <span className="text-[13px] font-medium text-ink">
                    Keep unlocked on this device
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
                  Stay unlocked on this browser across refreshes until your inactivity timer
                  expires. Use only on a personal device protected by a screen lock.
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={settings.keepUnlocked}
                aria-label="Keep vault unlocked on this device"
                disabled={!storageSupported}
                onClick={() => setKeepUnlocked(!settings.keepUnlocked)}
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sienna focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-45 ${
                  settings.keepUnlocked
                    ? 'border-ink bg-ink'
                    : 'border-rule-strong bg-cabinet'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 rounded-full bg-folio shadow-xs transition-transform ${
                    settings.keepUnlocked ? 'translate-x-5.5' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-2 font-mono text-[9.5px] tracking-[0.08em] uppercase">
              {settings.keepUnlocked && deviceKeyPersisted ? (
                <span className="inline-flex items-center gap-1 text-sage">
                  <ShieldCheck className="h-3 w-3" strokeWidth={1.8} />
                  Active on this device
                </span>
              ) : (
                <span className="text-ink-muted">Default · Locks on close or 10m idle</span>
              )}
              <span className="text-ink-muted">Personal device only</span>
            </div>

            {!storageSupported && (
              <p className="mt-2 text-[11.5px] text-sienna">
                This browser mode does not support staying unlocked across sessions.
              </p>
            )}
          </div>

          {/* 2. Inactivity Timeout Selector */}
          <div className={controlsDisabled ? 'opacity-50' : ''}>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase">
                <Clock className="h-3.5 w-3.5" strokeWidth={1.6} />
                Auto-{settings.actionOnExpire === 'signout' ? 'Sign Out' : 'Lock'} After Inactivity
              </span>
              <span className="font-mono text-[10px] text-sienna">
                {controlsDisabled ? '10 minutes' : durationLabel}
              </span>
            </div>

            <div className="mt-2 grid grid-cols-4 gap-1.5">
              {INACTIVITY_PRESETS.map((preset) => {
                const selected = settings.inactivityTimeoutMs === preset.ms;
                return (
                  <button
                    key={preset.ms}
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => setTimeoutMs(preset.ms)}
                    className={`h-8.5 rounded-[2px] border px-1.5 font-mono text-[10.5px] transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna disabled:cursor-not-allowed ${
                      selected && !controlsDisabled
                        ? 'border-ink bg-ink font-medium text-folio'
                        : 'border-rule bg-drawer/70 text-ink-secondary hover:border-ink hover:text-ink disabled:hover:border-rule disabled:hover:text-ink-secondary'
                    }`}
                  >
                    {preset.shortLabel}
                  </button>
                );
              })}
            </div>

            <p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">
              {settings.keepUnlocked
                ? `If you don't visit Armarium for ${durationLabel}, your session will automatically ${
                    settings.actionOnExpire === 'signout' ? 'sign out' : 'lock'
                  }. Clicking Lock or Sign Out ends it immediately.`
                : 'Turn on "Keep unlocked on this device" above to customize auto-lock duration and behavior.'}
            </p>
          </div>

          {/* 3. Action When Timer Expires */}
          <div className={controlsDisabled ? 'opacity-50' : ''}>
            <span className="block font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase">
              When Inactivity Expires
            </span>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => setActionOnExpire('lock')}
                className={`border p-2.5 text-left transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna disabled:cursor-not-allowed ${
                  settings.actionOnExpire === 'lock' && !controlsDisabled
                    ? 'border-ink bg-drawer ring-1 ring-inset ring-ink/20'
                    : 'border-rule bg-folio hover:border-rule-strong disabled:hover:border-rule'
                }`}
              >
                <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase">
                  <Lock className="h-3 w-3" strokeWidth={1.7} />
                  <span>Lock Vault</span>
                </div>
                <p className="mt-1 text-[11px] leading-snug text-ink-muted">
                  Stay signed in; ask for vault passphrase.
                </p>
              </button>

              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => setActionOnExpire('signout')}
                className={`border p-2.5 text-left transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-sienna disabled:cursor-not-allowed ${
                  settings.actionOnExpire === 'signout' && !controlsDisabled
                    ? 'border-sienna bg-sienna-soft/45 ring-1 ring-inset ring-sienna/25'
                    : 'border-rule bg-folio hover:border-rule-strong disabled:hover:border-rule'
                }`}
              >
                <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase">
                  <LogOut className="h-3 w-3 text-sienna" strokeWidth={1.7} />
                  <span>Sign Out</span>
                </div>
                <p className="mt-1 text-[11px] leading-snug text-ink-muted">
                  Lock vault and sign out of your account.
                </p>
              </button>
            </div>
          </div>
        </div>

        {/* Footer: Account & Immediate Lock / Sign Out */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule-strong bg-drawer px-4 py-3 sm:px-6">
          <span className="max-w-[180px] truncate font-mono text-[10px] text-ink-muted sm:max-w-[220px]">
            {userEmail || 'Signed in'}
          </span>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                onClose();
                onLockNow();
              }}
              className="inline-flex h-8 items-center gap-1 border border-rule-strong bg-folio px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink"
            >
              <Lock className="h-3 w-3" strokeWidth={1.7} />
              <span>Lock</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                onSignOut();
              }}
              className="inline-flex h-8 items-center gap-1 border border-sienna/45 bg-sienna-soft/60 px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-sienna uppercase transition-colors hover:border-sienna"
            >
              <LogOut className="h-3 w-3" strokeWidth={1.7} />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
