import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { VaultMetadata } from '../types/armarium';
import {
  MIN_VAULT_PASSPHRASE_LENGTH,
  clearVaultKey,
  createNewVaultMaterials,
  recoverVaultWithRecoveryKey,
  unlockVaultWithPassphrase,
} from '../lib/vaultCrypto';
import { generateVaultPassphrase } from '../lib/passphraseGenerator';
import {
  createVaultMetadata,
  loadVaultMetadata,
  resetUserVaultAndEncryptedItems,
  updateVaultWrappedDek,
} from '../lib/cabinetService';
import { ArmariumMark } from './ArmariumMark';
import { copyToClipboard } from './details/CopyField';
import { useConfirm } from './ConfirmDialog';

interface VaultUnlockScreenProps {
  userId: string;
  userEmail?: string;
  vaultMeta: VaultMetadata | null;
  pendingRecoveryKey: string | null;
  legacyItemCount: number;
  hasLockedDraft: boolean;
  keepUnlockedDefault?: boolean;
  inactivityDurationLabel?: string;
  deviceKeySupported?: boolean;
  warningSecondsLeft?: number | null;
  onResetIdleTimer?: () => void;
  onVaultCreated: (meta: VaultMetadata, recoveryKey: string) => void;
  onRecoveryAcknowledged: () => void;
  onVaultUnlocked: (keepUnlocked: boolean) => void;
  onVaultRecovered: (updatedMeta: VaultMetadata, keepUnlocked: boolean) => void;
  onVaultSetupConflict: (existingMeta: VaultMetadata) => void;
  onVaultReset: () => void;
  onSignOut: () => void;
}

export function VaultUnlockScreen({
  userId,
  userEmail,
  vaultMeta,
  pendingRecoveryKey,
  legacyItemCount,
  hasLockedDraft,
  keepUnlockedDefault = false,
  inactivityDurationLabel = '10 minutes',
  deviceKeySupported = false,
  warningSecondsLeft = null,
  onResetIdleTimer,
  onVaultCreated,
  onRecoveryAcknowledged,
  onVaultUnlocked,
  onVaultRecovered,
  onVaultSetupConflict,
  onVaultReset,
  onSignOut,
}: VaultUnlockScreenProps) {
  const confirm = useConfirm();

  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [rememberDevice, setRememberDevice] = useState(keepUnlockedDefault);
  const [generatedPassphrase, setGeneratedPassphrase] = useState<string | null>(null);
  const [copiedGeneratedPass, setCopiedGeneratedPass] = useState(false);

  useEffect(() => {
    setRememberDevice(keepUnlockedDefault);
  }, [keepUnlockedDefault]);

  const [recoverMode, setRecoverMode] = useState(false);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');

  const [recoverySavedAck, setRecoverySavedAck] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [downloadedRecovery, setDownloadedRecovery] = useState(false);

  const [showResetSection, setShowResetSection] = useState(false);
  const [resetConfirmationText, setResetConfirmationText] = useState('');

  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isRecoveryDisplay = pendingRecoveryKey !== null;
  const isSetup = !isRecoveryDisplay && vaultMeta === null;

  const inputClass =
    'mt-1.5 block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 px-3 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60';
  const labelClass =
    'block font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase';

  const handleGeneratePassphrase = () => {
    const next = generateVaultPassphrase(5);
    setPassphrase(next);
    setConfirmPassphrase('');
    setGeneratedPassphrase(next);
    setCopiedGeneratedPass(false);
    setShowPassphrase(true);
    setError(null);
  };

  const handleCopyGeneratedPassphrase = async () => {
    if (!passphrase) return;
    setError(null);
    const ok = await copyToClipboard(passphrase, { sensitive: true });
    if (ok) {
      setCopiedGeneratedPass(true);
      window.setTimeout(() => setCopiedGeneratedPass(false), 2500);
    } else {
      setError('Clipboard access was unavailable. Record the generated passphrase manually.');
    }
  };

  const handleCopyRecoveryKey = async () => {
    if (!pendingRecoveryKey) return;
    setError(null);
    const ok = await copyToClipboard(pendingRecoveryKey, { sensitive: true });
    if (ok) {
      setCopiedRecovery(true);
      window.setTimeout(() => setCopiedRecovery(false), 2500);
    } else {
      setError('Clipboard access was unavailable. Use Download or record the key manually.');
    }
  };

  const handleDownloadRecoveryKey = () => {
    if (!pendingRecoveryKey) return;
    const lines = [
      'ARMARIUM VAULT RECOVERY KEY',
      '============================================================',
      `Account:   ${userEmail ?? userId}`,
      `Generated: ${new Date().toISOString()}`,
      '',
      'Recovery Key:',
      pendingRecoveryKey,
      '',
      'IMPORTANT:',
      '- Store this file offline (password manager, printed paper, or encrypted media).',
      '- Armarium never stores or transmits this key to any server.',
      '- If you lose both your Vault Passphrase and this Recovery Key,',
      '  encrypted items in your cabinet cannot be recovered.',
      '',
    ].join('\n');

    const blob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = `armarium-recovery-key-${new Date().toISOString().slice(0, 10)}.txt`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setDownloadedRecovery(true);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const handleSetupSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      setError(`Vault passphrase must be at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError('Vault passphrases do not match.');
      return;
    }

    setBusy(true);
    setBusyLabel('Deriving vault key...');
    try {
      const { metadata, recoveryKey } = await createNewVaultMaterials(userId, passphrase);
      setBusyLabel('Saving encrypted vault metadata...');
      const res = await createVaultMetadata(metadata);

      if (res.conflict) {
        clearVaultKey();
        const existing = await loadVaultMetadata(userId);
        setPassphrase('');
        setConfirmPassphrase('');
        if (existing) {
          onVaultSetupConflict(existing);
          setNotice(
            'A vault was already created for this account in another tab. Enter your passphrase to unlock.'
          );
          return;
        }
        setError('Vault setup conflicted with another session. Please retry.');
        return;
      }

      setPassphrase('');
      setConfirmPassphrase('');
      setGeneratedPassphrase(null);
      setCopiedGeneratedPass(false);
      setRecoverySavedAck(false);
      setCopiedRecovery(false);
      setDownloadedRecovery(false);
      onVaultCreated(metadata, recoveryKey);
    } catch (err) {
      clearVaultKey();
      setError(err instanceof Error ? err.message : 'Unable to initialize vault. Please retry.');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  const handleUnlockSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!vaultMeta) return;
    setError(null);
    setNotice(null);

    if (!passphrase) {
      setError('Enter your vault passphrase to unlock.');
      return;
    }

    setBusy(true);
    setBusyLabel('Deriving key...');
    try {
      await unlockVaultWithPassphrase(userId, passphrase, vaultMeta);
      setPassphrase('');
      onVaultUnlocked(deviceKeySupported && rememberDevice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Incorrect vault passphrase.');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  const handleRecoverSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!vaultMeta) return;
    setError(null);
    setNotice(null);

    if (!recoveryKeyInput.trim()) {
      setError('Enter your recovery key.');
      return;
    }
    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      setError(`New vault passphrase must be at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError('New vault passphrases do not match.');
      return;
    }

    setBusy(true);
    setBusyLabel('Verifying recovery key...');
    try {
      const patch = await recoverVaultWithRecoveryKey(
        userId,
        recoveryKeyInput,
        passphrase,
        vaultMeta
      );
      setBusyLabel('Updating vault key...');
      const updated = await updateVaultWrappedDek(userId, patch);
      setRecoveryKeyInput('');
      setPassphrase('');
      setConfirmPassphrase('');
      setGeneratedPassphrase(null);
      setCopiedGeneratedPass(false);
      setRecoverMode(false);
      onVaultRecovered(updated, deviceKeySupported && rememberDevice);
    } catch (err) {
      clearVaultKey();
      setError(err instanceof Error ? err.message : 'Unable to recover vault.');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  const handleDestructiveReset = async () => {
    if (resetConfirmationText.trim() !== 'RESET') {
      setError('Type RESET in capital letters to enable vault reset.');
      return;
    }

    const ok = await confirm({
      eyebrow: 'Permanent Vault Reset',
      title: 'Delete all encrypted items and reset vault?',
      description:
        'Without your Vault Passphrase or Recovery Key, encrypted items cannot be decrypted. Proceeding permanently deletes all encrypted items in your cabinet and removes your vault key so you can create a new passphrase. This cannot be undone.',
      confirmLabel: 'Reset Vault',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    setBusy(true);
    setBusyLabel('Resetting vault...');
    setError(null);
    try {
      await resetUserVaultAndEncryptedItems(userId);
      clearVaultKey();
      setResetConfirmationText('');
      setShowResetSection(false);
      setRecoverMode(false);
      setPassphrase('');
      setConfirmPassphrase('');
      setRecoveryKeyInput('');
      onVaultReset();
    } catch (err) {
      setError(
        err instanceof Error && err.message.includes('attachment storage')
          ? err.message
          : 'Unable to reset vault right now. Please check your connection and try again.'
      );
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-cabinet text-ink">
      {/* Top Architectural Masthead */}
      <header className="border-b border-rule-strong bg-folio">
        <div className="mx-auto flex h-12 max-w-[1440px] items-center justify-between gap-2 px-3 sm:h-14 sm:gap-3 sm:px-4 md:px-8">
          <div className="flex items-center gap-2 sm:gap-2.5">
            <ArmariumMark className="h-[18px] w-[18px] text-ink sm:h-[20px] sm:w-[20px]" />
            <span className="text-[12px] font-semibold tracking-[0.16em] text-ink sm:text-[13px] sm:tracking-[0.22em]">
              ARMARIUM
            </span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {userEmail && (
              <span className="hidden truncate font-mono text-[10.5px] text-ink-muted sm:inline">
                {userEmail}
              </span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onSignOut}
              className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-rule bg-drawer px-2.5 font-mono text-[10px] tracking-[0.08em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink disabled:opacity-50 sm:h-8.5 sm:text-[10.5px]"
            >
              <LogOut className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Centered Vault Folio */}
      <main className="flex flex-1 items-center justify-center px-3 py-4 sm:px-6 sm:py-8 md:py-12">
        <div className="animate-folio w-full max-w-[500px] border border-rule-strong bg-folio shadow-[0_18px_48px_rgba(23,22,20,0.08)]">
          {/* STAGE A: ONE-TIME RECOVERY KEY DISPLAY */}
          {isRecoveryDisplay && pendingRecoveryKey ? (
            <div className="p-4 sm:p-8">
              <div className="flex items-center gap-2 font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>Shown Once Only · Offline Backup</span>
              </div>

              <h1 className="mt-1.5 font-serif text-[22px] leading-snug font-medium tracking-[-0.01em] text-ink sm:mt-2 sm:text-[27px]">
                Save your Recovery Key
              </h1>

              <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
                This 256-bit key is the only way to restore access to your encrypted items if you
                ever forget your Vault Passphrase. Armarium never transmits or stores it on any
                server.
              </p>

              {warningSecondsLeft !== null && (
                <div
                  role="status"
                  aria-live="polite"
                  className="mt-4 flex flex-wrap items-center justify-between gap-2 border border-sienna/45 bg-sienna-soft px-3.5 py-2 text-[12px] text-sienna"
                >
                  <span>
                    Screen will clear and lock in{' '}
                    <strong className="font-mono tabular-nums">{warningSecondsLeft}s</strong> due to
                    inactivity.
                  </span>
                  {onResetIdleTimer && (
                    <button
                      type="button"
                      onClick={onResetIdleTimer}
                      className="border border-sienna/50 bg-folio px-2 py-0.5 font-mono text-[10px] tracking-[0.08em] text-sienna uppercase hover:border-sienna"
                    >
                      Stay Here
                    </button>
                  )}
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="mt-4 border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
                >
                  {error}
                </div>
              )}

              <div className="mt-5 border border-rule-strong bg-drawer p-4">
                <p className="font-mono text-[9.5px] tracking-[0.16em] text-ink-muted uppercase">
                  256-Bit Vault Recovery Key
                </p>
                <p
                  data-testid="vault-recovery-key"
                  className="mt-2 select-all break-all font-mono text-[13.5px] leading-[1.7] font-medium tracking-[0.06em] text-ink"
                >
                  {pendingRecoveryKey}
                </p>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyRecoveryKey()}
                    className="inline-flex h-9 items-center gap-1.5 border border-rule-strong bg-folio px-3 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink"
                  >
                    {copiedRecovery ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-sage" strokeWidth={1.9} />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>Copy Key</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadRecoveryKey}
                    className="inline-flex h-9 items-center gap-1.5 border border-rule-strong bg-folio px-3 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink"
                  >
                    <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>{downloadedRecovery ? 'Downloaded (.txt)' : 'Download (.txt)'}</span>
                  </button>
                </div>
              </div>

              <ul className="mt-4 space-y-1.5 text-[12.5px] leading-relaxed text-ink-secondary">
                <li>
                  Store it offline in a password manager, encrypted backup, or printed paper in a
                  safe place.
                </li>
                <li>
                  Once you continue, this key is cleared from memory and cannot be displayed again.
                </li>
              </ul>

              <label className="mt-5 flex cursor-pointer items-start gap-2.5 border border-rule bg-drawer/50 px-3.5 py-3 text-[12.5px] text-ink">
                <input
                  type="checkbox"
                  checked={recoverySavedAck}
                  onChange={(e) => setRecoverySavedAck(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-ink"
                />
                <span>
                  I have saved my Recovery Key offline and understand it cannot be shown again.
                </span>
              </label>

              <button
                type="button"
                disabled={!recoverySavedAck}
                onClick={onRecoveryAcknowledged}
                className="mt-5 flex h-11 w-full items-center justify-center gap-2 rounded-[2px] bg-ink px-4 text-[13px] font-medium tracking-[0.04em] text-folio transition-colors hover:bg-[#2E2B26] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>Continue to Cabinet</span>
                <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          ) : isSetup ? (
            /* STAGE B: FIRST-TIME VAULT PASSPHRASE SETUP */
            <div className="p-4 sm:p-8">
              <div className="flex items-center gap-2 font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>Zero-Knowledge Vault Setup</span>
              </div>

              <h1 className="mt-1.5 font-serif text-[22px] leading-snug font-medium tracking-[-0.01em] text-ink sm:mt-2 sm:text-[27px]">
                Create your vault passphrase
              </h1>

              <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
                Armarium encrypts your item entries locally in your browser with AES-256-GCM before
                saving. Choose a separate passphrase from your sign-in password.
              </p>

              {legacyItemCount > 0 && (
                <div className="mt-4 border border-rule-strong bg-drawer/75 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-secondary">
                  You have{' '}
                  <strong className="font-medium text-ink">
                    {legacyItemCount} existing {legacyItemCount === 1 ? 'item' : 'items'}
                  </strong>{' '}
                  in your cabinet. After setting up your vault, you will be guided through verified
                  encryption without overwriting your data.
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="mt-4 border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
                >
                  {error}
                </div>
              )}

              {notice && (
                <div className="mt-4 border border-sage/40 bg-sage/10 px-3.5 py-2.5 text-[12.5px] text-sage">
                  {notice}
                </div>
              )}

              <form onSubmit={handleSetupSubmit} className="mt-5 space-y-4" noValidate>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="vault-setup-pass" className={labelClass}>
                      Vault Passphrase
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleGeneratePassphrase}
                      className="inline-flex items-center gap-1 font-mono text-[10px] tracking-[0.06em] text-sienna underline decoration-sienna/45 underline-offset-4 hover:decoration-sienna disabled:opacity-50"
                    >
                      <RefreshCw className="h-3 w-3" strokeWidth={1.7} />
                      <span>Generate</span>
                    </button>
                  </div>
                  <div className="relative mt-1.5">
                    <input
                      id="vault-setup-pass"
                      type={showPassphrase ? 'text' : 'password'}
                      autoFocus
                      autoComplete="new-password"
                      disabled={busy}
                      value={passphrase}
                      onChange={(e) => {
                        setPassphrase(e.target.value);
                        if (generatedPassphrase && e.target.value !== generatedPassphrase) {
                          setGeneratedPassphrase(null);
                        }
                      }}
                      placeholder="Enter vault passphrase"
                      className="block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 pr-10 pl-3 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((v) => !v)}
                      aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                    >
                      {showPassphrase ? (
                        <EyeOff className="h-4 w-4" strokeWidth={1.6} />
                      ) : (
                        <Eye className="h-4 w-4" strokeWidth={1.6} />
                      )}
                    </button>
                  </div>
                  {generatedPassphrase !== null && passphrase === generatedPassphrase ? (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border border-rule bg-drawer/65 px-2.5 py-2 text-[11.5px] text-ink-secondary">
                      <span>
                        Generated locally — copy or save this, then re-enter below to confirm.
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyGeneratedPassphrase()}
                        className="inline-flex shrink-0 items-center gap-1 border border-rule-strong bg-folio px-2 py-0.5 font-mono text-[10px] tracking-[0.06em] text-ink uppercase hover:border-ink"
                      >
                        {copiedGeneratedPass ? (
                          <>
                            <Check className="h-3 w-3 text-sage" strokeWidth={1.9} />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" strokeWidth={1.6} />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    <p className="mt-1 font-mono text-[10px] text-ink-muted">
                      Minimum {MIN_VAULT_PASSPHRASE_LENGTH} characters · Derived locally with
                      Argon2id
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="vault-setup-confirm" className={labelClass}>
                    Confirm Vault Passphrase
                  </label>
                  <input
                    id="vault-setup-confirm"
                    type={showPassphrase ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={busy}
                    value={confirmPassphrase}
                    onChange={(e) => setConfirmPassphrase(e.target.value)}
                    placeholder="Confirm vault passphrase"
                    className={inputClass}
                  />
                </div>

                <button
                  type="submit"
                  disabled={busy}
                  className="mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-[2px] bg-ink px-4 text-[13px] font-medium tracking-[0.04em] text-folio transition-colors hover:bg-[#2E2B26] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span>{busy ? busyLabel || 'Setting up vault...' : 'Create Vault'}</span>
                  {!busy && <ArrowRight className="h-4 w-4" strokeWidth={1.75} />}
                </button>
              </form>
            </div>
          ) : !recoverMode ? (
            /* STAGE C: UNLOCK EXISTING VAULT */
            <div className="p-4 sm:p-8">
              <div className="flex items-center gap-2 font-mono text-[10px] font-medium tracking-[0.18em] text-ink-muted uppercase">
                <Lock className="h-3.5 w-3.5 text-sienna" strokeWidth={1.7} />
                <span>Vault Locked</span>
              </div>

              <h1 className="mt-1.5 font-serif text-[22px] leading-snug font-medium tracking-[-0.01em] text-ink sm:mt-2 sm:text-[27px]">
                Unlock your vault
              </h1>

              <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-secondary">
                Enter your vault passphrase to decrypt your cabinet entries on this device.
              </p>

              {hasLockedDraft && (
                <div className="mt-4 border border-rule-strong bg-drawer/75 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-secondary">
                  Your unsaved item draft is encrypted in this tab&apos;s memory and will restore
                  when you unlock. Closing or refreshing this tab will discard it.
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="mt-4 border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
                >
                  {error}
                </div>
              )}

              {notice && (
                <div className="mt-4 border border-sage/40 bg-sage/10 px-3.5 py-2.5 text-[12.5px] text-sage">
                  {notice}
                </div>
              )}

              <form onSubmit={handleUnlockSubmit} className="mt-5 space-y-4" noValidate>
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="vault-unlock-pass" className={labelClass}>
                      Vault Passphrase
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setError(null);
                        setNotice(null);
                        setPassphrase('');
                        setConfirmPassphrase('');
                        setRecoverMode(true);
                      }}
                      className="font-mono text-[10px] tracking-[0.06em] text-ink-muted underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna disabled:opacity-50"
                    >
                      Forgot vault passphrase?
                    </button>
                  </div>

                  <div className="relative mt-1.5">
                    <input
                      id="vault-unlock-pass"
                      type={showPassphrase ? 'text' : 'password'}
                      autoFocus
                      autoComplete="current-password"
                      disabled={busy}
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      placeholder="Enter vault passphrase"
                      className="block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 pr-10 pl-3 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((v) => !v)}
                      aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                    >
                      {showPassphrase ? (
                        <EyeOff className="h-4 w-4" strokeWidth={1.6} />
                      ) : (
                        <Eye className="h-4 w-4" strokeWidth={1.6} />
                      )}
                    </button>
                  </div>
                </div>

                {deviceKeySupported && (
                  <label className="flex cursor-pointer items-start gap-2 border border-rule bg-drawer/45 px-3 py-2 text-[12px] text-ink-secondary">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={rememberDevice}
                      onChange={(e) => setRememberDevice(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-ink"
                    />
                    <span className="leading-snug">
                      Keep unlocked on this device{' '}
                      <span className="font-mono text-[10px] text-ink-muted">
                        ({inactivityDurationLabel} inactivity)
                      </span>
                    </span>
                  </label>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-[2px] bg-ink px-4 text-[13px] font-medium tracking-[0.04em] text-folio transition-colors hover:bg-[#2E2B26] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span>{busy ? busyLabel || 'Unlocking...' : 'Unlock Vault'}</span>
                  {!busy && <ArrowRight className="h-4 w-4" strokeWidth={1.75} />}
                </button>
              </form>
            </div>
          ) : (
            /* STAGE D: RECOVER WITH RECOVERY KEY (+ DESTRUCTIVE RESET) */
            <div className="p-4 sm:p-8">
              <div className="flex items-center gap-2 font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>Vault Recovery</span>
              </div>

              <h1 className="mt-1.5 font-serif text-[22px] leading-snug font-medium tracking-[-0.01em] text-ink sm:mt-2 sm:text-[27px]">
                Recover your vault
              </h1>

              <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-secondary">
                Enter your 256-bit Recovery Key and choose a new Vault Passphrase. All existing
                encrypted items remain intact.
              </p>

              {error && (
                <div
                  role="alert"
                  className="mt-4 border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
                >
                  {error}
                </div>
              )}

              <form onSubmit={handleRecoverSubmit} className="mt-5 space-y-4" noValidate>
                <div>
                  <label htmlFor="vault-recovery-input" className={labelClass}>
                    Recovery Key
                  </label>
                  <textarea
                    id="vault-recovery-input"
                    rows={2}
                    spellCheck={false}
                    autoComplete="off"
                    disabled={busy}
                    value={recoveryKeyInput}
                    onChange={(e) => setRecoveryKeyInput(e.target.value)}
                    placeholder="Enter your recovery key"
                    className="mt-1.5 block w-full rounded-[2px] border border-rule bg-drawer/55 px-3 py-2 font-mono text-[12.5px] text-ink uppercase placeholder:font-sans placeholder:normal-case placeholder:text-ink-muted focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="vault-recover-new-pass" className={labelClass}>
                      New Vault Passphrase
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleGeneratePassphrase}
                      className="inline-flex items-center gap-1 font-mono text-[10px] tracking-[0.06em] text-sienna underline decoration-sienna/45 underline-offset-4 hover:decoration-sienna disabled:opacity-50"
                    >
                      <RefreshCw className="h-3 w-3" strokeWidth={1.7} />
                      <span>Generate</span>
                    </button>
                  </div>
                  <div className="relative mt-1.5">
                    <input
                      id="vault-recover-new-pass"
                      type={showPassphrase ? 'text' : 'password'}
                      autoComplete="new-password"
                      disabled={busy}
                      value={passphrase}
                      onChange={(e) => {
                        setPassphrase(e.target.value);
                        if (generatedPassphrase && e.target.value !== generatedPassphrase) {
                          setGeneratedPassphrase(null);
                        }
                      }}
                      placeholder="New vault passphrase"
                      className="block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 pr-10 pl-3 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((v) => !v)}
                      aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                    >
                      {showPassphrase ? (
                        <EyeOff className="h-4 w-4" strokeWidth={1.6} />
                      ) : (
                        <Eye className="h-4 w-4" strokeWidth={1.6} />
                      )}
                    </button>
                  </div>
                  {generatedPassphrase !== null && passphrase === generatedPassphrase ? (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border border-rule bg-drawer/65 px-2.5 py-2 text-[11.5px] text-ink-secondary">
                      <span>
                        Generated locally — copy or save this, then re-enter below to confirm.
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyGeneratedPassphrase()}
                        className="inline-flex shrink-0 items-center gap-1 border border-rule-strong bg-folio px-2 py-0.5 font-mono text-[10px] tracking-[0.06em] text-ink uppercase hover:border-ink"
                      >
                        {copiedGeneratedPass ? (
                          <>
                            <Check className="h-3 w-3 text-sage" strokeWidth={1.9} />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" strokeWidth={1.6} />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    <p className="mt-1 font-mono text-[10px] text-ink-muted">
                      Minimum {MIN_VAULT_PASSPHRASE_LENGTH} characters
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="vault-recover-confirm-pass" className={labelClass}>
                    Confirm New Passphrase
                  </label>
                  <input
                    id="vault-recover-confirm-pass"
                    type={showPassphrase ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={busy}
                    value={confirmPassphrase}
                    onChange={(e) => setConfirmPassphrase(e.target.value)}
                    placeholder="Confirm new passphrase"
                    className={inputClass}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setRecoverMode(false);
                      setShowResetSection(false);
                      setRecoveryKeyInput('');
                      setPassphrase('');
                      setConfirmPassphrase('');
                      setGeneratedPassphrase(null);
                      setCopiedGeneratedPass(false);
                    }}
                    className="h-10 border border-rule-strong bg-drawer px-3.5 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-secondary uppercase hover:border-ink hover:text-ink disabled:opacity-50"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="flex h-10 flex-1 items-center justify-center gap-2 rounded-[2px] bg-ink px-4 text-[13px] font-medium text-folio transition-colors hover:bg-[#2E2B26] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span>{busy ? busyLabel || 'Recovering...' : 'Recover & Unlock'}</span>
                    {!busy && <ArrowRight className="h-4 w-4" strokeWidth={1.75} />}
                  </button>
                </div>
              </form>

              {/* Last-Resort Destructive Vault Reset */}
              <div className="mt-6 border-t border-rule pt-4">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowResetSection((v) => !v)}
                  className="font-mono text-[10.5px] tracking-[0.06em] text-ink-muted underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna"
                >
                  {showResetSection
                    ? 'Hide vault reset option'
                    : 'Lost both your passphrase and recovery key?'}
                </button>

                {showResetSection && (
                  <div className="mt-3 border border-sienna/40 bg-sienna-soft/45 p-4">
                    <div className="flex items-start gap-2 text-[12.5px] text-sienna">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.7} />
                      <p className="leading-relaxed">
                        Because Armarium encrypts data zero-knowledge in your browser, forgotten
                        keys cannot be reset remotely. Resetting your vault permanently deletes all
                        encrypted items and removes your current vault key.
                      </p>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        disabled={busy}
                        value={resetConfirmationText}
                        onChange={(e) => setResetConfirmationText(e.target.value)}
                        placeholder="Type RESET to confirm"
                        aria-label="Type RESET to confirm vault reset"
                        className="h-9 min-w-[160px] flex-1 rounded-[2px] border border-sienna/45 bg-folio px-2.5 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-sienna focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={busy || resetConfirmationText.trim() !== 'RESET'}
                        onClick={() => void handleDestructiveReset()}
                        className="h-9 rounded-[2px] bg-sienna px-3.5 font-mono text-[10.5px] font-medium tracking-[0.08em] text-folio uppercase transition-colors hover:bg-[#75321E] disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        Reset Vault
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Subtle Architectural Footer */}
          <div className="flex items-center justify-between border-t border-rule bg-drawer/55 px-4 py-2.5 font-mono text-[9px] tracking-[0.1em] text-ink-muted uppercase sm:px-8 sm:py-3 sm:text-[9.5px] sm:tracking-[0.12em]">
            <span>AES-256-GCM · ARGON2ID</span>
            <span>
              {deviceKeySupported && rememberDevice && !isSetup && !isRecoveryDisplay
                ? 'TRUSTED DEVICE · NON-EXTRACTABLE'
                : 'KEY HELD IN MEMORY ONLY'}
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
