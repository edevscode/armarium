import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Download, Lock, ShieldCheck, X } from 'lucide-react';
import type { MigrationCounts } from '../types/armarium';
import {
  exportUserMigrationBackup,
  getMigrationCounts,
  loadMigrationQueue,
  migrateSingleItemToV1,
  scrubSingleV1ItemToV2,
  verifyAllV1ItemsDecrypt,
} from '../lib/cabinetService';

interface VaultMigrationModalProps {
  isOpen: boolean;
  userId: string;
  counts: MigrationCounts;
  hasFreshUnlockSinceEncrypt: boolean;
  onCountsUpdated: (counts: MigrationCounts) => void;
  onRequireFreshUnlock: () => void;
  onRequestLockNow: () => void;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
}

export function VaultMigrationModal({
  isOpen,
  userId,
  counts,
  hasFreshUnlockSinceEncrypt,
  onCountsUpdated,
  onRequireFreshUnlock,
  onRequestLockNow,
  onBusyChange,
  onClose,
}: VaultMigrationModalProps) {
  const [runningStage, setRunningStage] = useState<'encrypt' | 'verify' | 'scrub' | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);
  const [verifiedCountThisUnlock, setVerifiedCountThisUnlock] = useState<number | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [backupLoading, setBackupLoading] = useState(false);
  const [scrubConfirmAck, setScrubConfirmAck] = useState(false);
  const pauseRequestedRef = useRef(false);

  useEffect(() => {
    onBusyChange(runningStage !== null);
    return () => onBusyChange(false);
  }, [runningStage, onBusyChange]);

  // Reset post-unlock verification state whenever a fresh unlock hasn't occurred
  useEffect(() => {
    if (!hasFreshUnlockSinceEncrypt) {
      setVerifiedCountThisUnlock(null);
      setScrubConfirmAck(false);
    }
  }, [hasFreshUnlockSinceEncrypt]);

  // Close with Escape when idle
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && runningStage === null) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, runningStage, onClose]);

  if (!isOpen) return null;

  const isBusy = runningStage !== null;
  const stage: 'encrypt' | 'needs-unlock' | 'scrub' | 'done' =
    counts.v0Count > 0
      ? 'encrypt'
      : counts.v1Count > 0
        ? hasFreshUnlockSinceEncrypt
          ? 'scrub'
          : 'needs-unlock'
        : 'done';

  const handleRunEncryptStage = async () => {
    setError(null);
    pauseRequestedRef.current = false;
    setRunningStage('encrypt');

    try {
      const queue = await loadMigrationQueue(userId, 0);
      if (queue.length === 0) {
        const refreshed = await getMigrationCounts(userId);
        onCountsUpdated(refreshed);
        return;
      }

      setProgress({ done: 0, total: queue.length, label: 'Preparing encryption...' });
      for (let i = 0; i < queue.length; i++) {
        if (pauseRequestedRef.current) break;
        const entry = queue[i];
        setProgress({
          done: i,
          total: queue.length,
          label: `Encrypting & verifying "${entry.title}" (${i + 1}/${queue.length})`,
        });

        await migrateSingleItemToV1(userId, entry.id);

        setProgress({
          done: i + 1,
          total: queue.length,
          label: `Verified "${entry.title}" (${i + 1}/${queue.length})`,
        });
      }

      const refreshed = await getMigrationCounts(userId);
      onCountsUpdated(refreshed);
      if (refreshed.v0Count === 0 && refreshed.v1Count > 0) {
        onRequireFreshUnlock();
      }
    } catch (err) {
      const refreshed = await getMigrationCounts(userId).catch(() => null);
      if (refreshed) onCountsUpdated(refreshed);
      setError(
        err instanceof Error
          ? err.message
          : 'Encryption interrupted. Legacy plaintext was preserved; click Retry to resume.'
      );
    } finally {
      setRunningStage(null);
      setProgress(null);
    }
  };

  const handleVerifyV1AfterUnlock = async () => {
    setError(null);
    setRunningStage('verify');
    setProgress({ done: 0, total: Math.max(1, counts.v1Count), label: 'Verifying decryption...' });

    try {
      const res = await verifyAllV1ItemsDecrypt(userId, (done, total) => {
        setProgress({
          done,
          total,
          label: `Decrypting & verifying item ${done} of ${total}`,
        });
      });
      setVerifiedCountThisUnlock(res.verified);
    } catch (err) {
      setVerifiedCountThisUnlock(null);
      setError(
        err instanceof Error
          ? err.message
          : 'Verification failed for one or more encrypted items. Legacy plaintext scrub is blocked.'
      );
    } finally {
      setRunningStage(null);
      setProgress(null);
    }
  };

  const handleDownloadBackup = async () => {
    setError(null);
    setBackupLoading(true);
    try {
      const res = await exportUserMigrationBackup(userId);
      setBackupNotice(
        `Saved ${res.filename} (${res.itemCount} ${res.itemCount === 1 ? 'item' : 'items'}). Store offline and delete when no longer needed.`
      );
    } catch {
      setError('Unable to export local backup right now. Please try again.');
    } finally {
      setBackupLoading(false);
    }
  };

  const handleRunScrubStage = async () => {
    if (verifiedCountThisUnlock === null || !scrubConfirmAck) return;
    setError(null);
    pauseRequestedRef.current = false;
    setRunningStage('scrub');

    try {
      const queue = await loadMigrationQueue(userId, 1);
      if (queue.length === 0) {
        const refreshed = await getMigrationCounts(userId);
        onCountsUpdated(refreshed);
        return;
      }

      setProgress({ done: 0, total: queue.length, label: 'Scrubbing legacy plaintext...' });
      for (let i = 0; i < queue.length; i++) {
        if (pauseRequestedRef.current) break;
        const entry = queue[i];
        setProgress({
          done: i,
          total: queue.length,
          label: `Verifying & scrubbing "${entry.title}" (${i + 1}/${queue.length})`,
        });

        await scrubSingleV1ItemToV2(userId, entry.id);

        setProgress({
          done: i + 1,
          total: queue.length,
          label: `Scrubbed "${entry.title}" (${i + 1}/${queue.length})`,
        });
      }

      const refreshed = await getMigrationCounts(userId);
      onCountsUpdated(refreshed);
    } catch (err) {
      const refreshed = await getMigrationCounts(userId).catch(() => null);
      if (refreshed) onCountsUpdated(refreshed);
      setError(
        err instanceof Error
          ? err.message
          : 'Scrub interrupted. Already-scrubbed items are safe; click Retry to finish remaining items.'
      );
    } finally {
      setRunningStage(null);
      setProgress(null);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="vault-migration-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onClose();
      }}
      className="fixed inset-0 z-[9500] flex items-center justify-center bg-ink/40 p-4 backdrop-blur-[1px]"
    >
      <div className="animate-folio w-full max-w-[540px] rounded-[2px] border border-rule-strong border-t-2 border-t-ink bg-folio shadow-[0_24px_60px_rgba(23,22,20,0.22)]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-rule px-6 py-4">
          <div>
            <p className="font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
              Zero-Knowledge Vault Migration
            </p>
            <h2
              id="vault-migration-title"
              className="mt-1 font-serif text-[23px] leading-snug font-medium text-ink"
            >
              {stage === 'encrypt'
                ? 'Encrypt existing cabinet items'
                : stage === 'needs-unlock'
                  ? 'Verify vault unlock before scrubbing'
                  : stage === 'scrub'
                    ? 'Remove legacy plaintext'
                    : 'Vault migration complete'}
            </h2>
          </div>

          {!isBusy && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close migration dialog"
              className="p-1 text-ink-muted hover:text-ink"
            >
              <X className="h-4 w-4" strokeWidth={1.7} />
            </button>
          )}
        </div>

        {/* Body */}
        <div className="space-y-3.5 px-4 py-4 sm:space-y-4 sm:px-6 sm:py-5">
          {/* Status Counters */}
          <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
            <div className="border border-rule bg-drawer/65 px-2.5 py-2 sm:px-3 sm:py-2.5">
              <div className="font-mono text-[8.5px] tracking-[0.08em] text-ink-muted uppercase sm:text-[9.5px] sm:tracking-[0.12em]">
                Legacy (v0)
              </div>
              <div className="mt-0.5 font-mono text-[16px] font-medium text-ink tabular-nums sm:mt-1 sm:text-[18px]">
                {counts.v0Count}
              </div>
            </div>
            <div className="border border-rule bg-drawer/65 px-2.5 py-2 sm:px-3 sm:py-2.5">
              <div className="font-mono text-[8.5px] tracking-[0.08em] text-ink-muted uppercase sm:text-[9.5px] sm:tracking-[0.12em]">
                Verified (v1)
              </div>
              <div className="mt-0.5 font-mono text-[16px] font-medium text-ink tabular-nums sm:mt-1 sm:text-[18px]">
                {counts.v1Count}
              </div>
            </div>
            <div className="border border-rule bg-drawer/65 px-2.5 py-2 sm:px-3 sm:py-2.5">
              <div className="font-mono text-[8.5px] tracking-[0.08em] text-ink-muted uppercase sm:text-[9.5px] sm:tracking-[0.12em]">
                Encrypted (v2)
              </div>
              <div className="mt-0.5 font-mono text-[16px] font-medium text-sage tabular-nums sm:mt-1 sm:text-[18px]">
                {counts.v2Count}
              </div>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
            >
              {error}
            </div>
          )}

          {progress && (
            <div className="border border-rule-strong bg-drawer/70 px-4 py-3">
              <div className="flex items-center justify-between gap-3 font-mono text-[11px]">
                <span className="truncate text-ink">{progress.label}</span>
                <span className="shrink-0 text-sienna tabular-nums">
                  {Math.round((progress.done / Math.max(1, progress.total)) * 100)}%
                </span>
              </div>
              <div className="mt-2 h-[2px] w-full overflow-hidden bg-rule">
                <div
                  className="h-full bg-sienna transition-[width] duration-150"
                  style={{
                    width: `${Math.max(4, Math.round((progress.done / Math.max(1, progress.total)) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* STAGE 1: ENCRYPT v0 -> v1 */}
          {stage === 'encrypt' && (
            <div className="space-y-3 text-[13.5px] leading-relaxed text-ink-secondary">
              <p>
                Each legacy item will be encrypted locally in your browser using AES-256-GCM and
                immediately read back and decrypted to confirm an exact match.
              </p>
              <p>
                Your original database plaintext is{' '}
                <strong className="font-medium text-ink">not deleted or overwritten</strong> in this
                step, so the process is safely resumable and reversible.
              </p>
            </div>
          )}

          {/* STAGE 2: REQUIRE FRESH LOCK -> UNLOCK */}
          {stage === 'needs-unlock' && (
            <div className="space-y-3 text-[13.5px] leading-relaxed text-ink-secondary">
              <div className="flex items-start gap-2.5 border border-sage/35 bg-sage/10 px-3.5 py-3 text-[13px] text-ink">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-sage" strokeWidth={1.7} />
                <span>
                  All {counts.v1Count} legacy {counts.v1Count === 1 ? 'item has' : 'items have'}{' '}
                  been encrypted and read-back verified.
                </span>
              </div>
              <p>
                Before permanently removing legacy plaintext from the database, lock your vault and
                unlock it once with your Vault Passphrase so Armarium can confirm every item
                decrypts with a freshly derived key.
              </p>
            </div>
          )}

          {/* STAGE 3: VERIFY AFTER UNLOCK + IRREVERSIBLE SCRUB v1 -> v2 */}
          {stage === 'scrub' && (
            <div className="space-y-4">
              {verifiedCountThisUnlock === null ? (
                <div className="space-y-3 text-[13.5px] leading-relaxed text-ink-secondary">
                  <p>
                    Your vault has been freshly unlocked. Run a full decryption check across all{' '}
                    <strong className="font-medium text-ink">
                      {counts.v1Count} verified {counts.v1Count === 1 ? 'item' : 'items'}
                    </strong>{' '}
                    before enabling plaintext removal.
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex items-start gap-2.5 border border-sage/35 bg-sage/10 px-3.5 py-2.5 text-[12.5px] text-ink">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-sage" strokeWidth={1.7} />
                    <span>
                      All {verifiedCountThisUnlock} encrypted{' '}
                      {verifiedCountThisUnlock === 1 ? 'item' : 'items'} decrypted cleanly with your
                      freshly unlocked vault key.
                    </span>
                  </div>

                  <div className="flex items-start gap-2.5 border border-sienna/40 bg-sienna-soft/50 px-3.5 py-3 text-[12.5px] leading-relaxed text-sienna">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.7} />
                    <span>
                      Removing legacy plaintext is irreversible. Once complete, your database stores
                      only encrypted ciphertext for item entries.
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border border-rule bg-drawer/50 px-3.5 py-2.5">
                    <span className="text-[12.5px] text-ink-secondary">
                      Optional local backup before scrub
                    </span>
                    <button
                      type="button"
                      disabled={isBusy || backupLoading}
                      onClick={() => void handleDownloadBackup()}
                      className="inline-flex h-8 items-center gap-1.5 border border-rule-strong bg-folio px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink uppercase hover:border-ink disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                      <span>{backupLoading ? 'Exporting...' : 'Download Backup (.json)'}</span>
                    </button>
                  </div>

                  {backupNotice && (
                    <p className="font-mono text-[11px] leading-relaxed text-sage">
                      {backupNotice}
                    </p>
                  )}

                  <label className="flex cursor-pointer items-start gap-2.5 border border-rule bg-drawer/45 px-3.5 py-3 text-[12.5px] text-ink">
                    <input
                      type="checkbox"
                      disabled={isBusy}
                      checked={scrubConfirmAck}
                      onChange={(e) => setScrubConfirmAck(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-ink"
                    />
                    <span>
                      I confirm my Recovery Key is saved offline and I want to permanently scrub
                      legacy plaintext from the database.
                    </span>
                  </label>
                </>
              )}
            </div>
          )}

          {/* STAGE 4: COMPLETE */}
          {stage === 'done' && (
            <div className="flex items-start gap-2.5 border border-sage/35 bg-sage/10 px-4 py-3.5 text-[13.5px] leading-relaxed text-ink">
              <CheckCircle2 className="mt-0.5 h-4.5 w-4.5 shrink-0 text-sage" strokeWidth={1.7} />
              <span>
                All {counts.v2Count} {counts.v2Count === 1 ? 'item is' : 'items are'} encrypted
                end-to-end in your vault and no legacy plaintext remains.
              </span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-rule bg-drawer px-6 py-3.5">
          {isBusy ? (
            runningStage !== 'verify' && (
              <button
                type="button"
                onClick={() => {
                  pauseRequestedRef.current = true;
                }}
                className="rounded-[2px] border border-rule-strong bg-folio px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-ink uppercase hover:border-ink"
              >
                Pause After Current Item
              </button>
            )
          ) : stage === 'encrypt' ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-[2px] border border-rule-strong bg-folio px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
              >
                Later
              </button>
              <button
                type="button"
                onClick={() => void handleRunEncryptStage()}
                className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
              >
                {counts.v1Count > 0 || error ? 'Resume Encryption' : 'Encrypt Legacy Items'}
              </button>
            </>
          ) : stage === 'needs-unlock' ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-[2px] border border-rule-strong bg-folio px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
              >
                Later
              </button>
              <button
                type="button"
                onClick={onRequestLockNow}
                className="inline-flex items-center gap-1.5 rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
              >
                <Lock className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>Lock Vault Now</span>
              </button>
            </>
          ) : stage === 'scrub' ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-[2px] border border-rule-strong bg-folio px-3.5 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-ink-secondary uppercase hover:border-ink hover:text-ink"
              >
                Later
              </button>
              {verifiedCountThisUnlock === null ? (
                <button
                  type="button"
                  onClick={() => void handleVerifyV1AfterUnlock()}
                  className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
                >
                  Verify All Encrypted Items
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!scrubConfirmAck}
                  onClick={() => void handleRunScrubStage()}
                  className="rounded-[2px] bg-sienna px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase hover:bg-[#75321E] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Remove Legacy Plaintext
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="rounded-[2px] bg-ink px-4 py-2 font-mono text-[11px] font-medium tracking-[0.08em] text-folio uppercase hover:bg-[#2E2B26]"
            >
              Done
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
