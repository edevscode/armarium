export type InactivityAction = 'lock' | 'signout';

export interface VaultDeviceSettings {
  keepUnlocked: boolean;
  inactivityTimeoutMs: number;
  actionOnExpire: InactivityAction;
}

export interface InactivityPreset {
  label: string;
  shortLabel: string;
  ms: number;
}

export const DEFAULT_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export const INACTIVITY_PRESETS: readonly InactivityPreset[] = [
  { label: '10 minutes', shortLabel: '10 min', ms: 10 * 60 * 1000 },
  { label: '30 minutes', shortLabel: '30 min', ms: 30 * 60 * 1000 },
  { label: '1 hour', shortLabel: '1 hr', ms: 60 * 60 * 1000 },
  { label: '6 hours', shortLabel: '6 hrs', ms: 6 * 60 * 60 * 1000 },
  { label: '1 day', shortLabel: '1 day', ms: 24 * 60 * 60 * 1000 },
  { label: '7 days', shortLabel: '1 week', ms: 7 * 24 * 60 * 60 * 1000 },
  { label: '14 days', shortLabel: '2 weeks', ms: 14 * 24 * 60 * 60 * 1000 },
  { label: '30 days', shortLabel: '30 days', ms: 30 * 24 * 60 * 60 * 1000 },
] as const;

const VALID_TIMEOUT_SET = new Set<number>(INACTIVITY_PRESETS.map((p) => p.ms));
const PREFS_KEY_PREFIX = 'armarium:vault-prefs:v1:';

export const DEFAULT_VAULT_SETTINGS: VaultDeviceSettings = {
  keepUnlocked: false,
  inactivityTimeoutMs: DEFAULT_INACTIVITY_TIMEOUT_MS,
  actionOnExpire: 'lock',
};

export function formatInactivityDuration(ms: number): string {
  const match = INACTIVITY_PRESETS.find((p) => p.ms === ms);
  return match ? match.label : '10 minutes';
}

export function sanitizeVaultSettings(raw: unknown): VaultDeviceSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_VAULT_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const keepUnlocked = obj.keepUnlocked === true;
  const rawTimeout = typeof obj.inactivityTimeoutMs === 'number' ? obj.inactivityTimeoutMs : NaN;
  const inactivityTimeoutMs = VALID_TIMEOUT_SET.has(rawTimeout)
    ? rawTimeout
    : DEFAULT_INACTIVITY_TIMEOUT_MS;
  const actionOnExpire: InactivityAction = obj.actionOnExpire === 'signout' ? 'signout' : 'lock';
  return { keepUnlocked, inactivityTimeoutMs, actionOnExpire };
}

/**
 * Loads non-sensitive device preferences (timer duration, auto-action, trusted-device flag).
 * Never stores passphrases, keys, or vault content.
 */
export function loadVaultSettings(userId: string): VaultDeviceSettings {
  try {
    const raw = window.localStorage.getItem(`${PREFS_KEY_PREFIX}${userId}`);
    if (!raw) return { ...DEFAULT_VAULT_SETTINGS };
    return sanitizeVaultSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_VAULT_SETTINGS };
  }
}

export function saveVaultSettings(userId: string, next: VaultDeviceSettings): VaultDeviceSettings {
  const clean = sanitizeVaultSettings(next);
  try {
    window.localStorage.setItem(`${PREFS_KEY_PREFIX}${userId}`, JSON.stringify(clean));
  } catch {
    // Ignore storage unavailability in private/restricted browser contexts
  }
  return clean;
}
