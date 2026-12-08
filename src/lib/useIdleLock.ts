import { useCallback, useEffect, useRef, useState } from 'react';

interface UseIdleLockOptions {
  enabled: boolean;
  timeoutMs?: number;
  warningMs?: number;
  onLock: () => void;
  onActivity?: () => void;
}

/**
 * Tracks user activity and fires onLock after timeoutMs of inactivity,
 * surfacing a live countdown during the final warningMs window.
 */
export function useIdleLock({
  enabled,
  timeoutMs = 10 * 60 * 1000, // 10 minutes default
  warningMs = 60 * 1000, // 60-second pre-lock warning
  onLock,
  onActivity,
}: UseIdleLockOptions): {
  warningSecondsLeft: number | null;
  resetIdleTimer: () => void;
} {
  const [warningSecondsLeft, setWarningSecondsLeft] = useState<number | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const lockedRef = useRef<boolean>(false);
  const onLockRef = useRef(onLock);
  onLockRef.current = onLock;
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;

  const resetIdleTimer = useCallback(() => {
    lastActivityRef.current = Date.now();
    lockedRef.current = false;
    setWarningSecondsLeft(null);
    onActivityRef.current?.();
  }, []);

  useEffect(() => {
    if (!enabled) {
      setWarningSecondsLeft(null);
      lockedRef.current = false;
      return;
    }

    lastActivityRef.current = Date.now();
    lockedRef.current = false;

    let lastRecorded = Date.now();
    let lastNotifiedActivity = Date.now();
    const recordActivity = () => {
      const now = Date.now();
      // Throttle DOM activity resets to once per second
      if (now - lastRecorded < 1000) return;
      lastRecorded = now;
      lastActivityRef.current = now;
      setWarningSecondsLeft((prev) => (prev !== null ? null : prev));
      // Throttle persistence callback to once every 60 seconds
      if (now - lastNotifiedActivity >= 60_000) {
        lastNotifiedActivity = now;
        onActivityRef.current?.();
      }
    };

    const events: (keyof WindowEventMap)[] = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    for (const evt of events) {
      window.addEventListener(evt, recordActivity, { passive: true });
    }

    const tick = () => {
      if (lockedRef.current) return;
      const elapsed = Date.now() - lastActivityRef.current;
      const remaining = timeoutMs - elapsed;

      if (remaining <= 0) {
        lockedRef.current = true;
        setWarningSecondsLeft(null);
        onLockRef.current();
      } else if (remaining <= warningMs) {
        setWarningSecondsLeft(Math.max(1, Math.ceil(remaining / 1000)));
      } else {
        setWarningSecondsLeft((prev) => (prev !== null ? null : prev));
      }
    };

    const interval = window.setInterval(tick, 1000);
    const onVisibilityChange = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      for (const evt of events) {
        window.removeEventListener(evt, recordActivity);
      }
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, timeoutMs, warningMs]);

  return { warningSecondsLeft, resetIdleTimer };
}
