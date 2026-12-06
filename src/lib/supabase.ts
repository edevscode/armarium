import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

/**
 * Custom fetch with a per-attempt timeout and one automatic retry on network drops,
 * preventing Supabase auth/DB calls from hanging indefinitely when an ISP stalls a socket.
 */
async function resilientFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const maxAttempts = 3;
  const timeoutMs = 10_000;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const externalSignal = init?.signal;

    const handleExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', handleExternalAbort, { once: true });
      }
    }

    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(input, { ...init, signal: controller.signal });
      window.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', handleExternalAbort);
      return response;
    } catch (err) {
      window.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', handleExternalAbort);
      lastError = err;

      if (externalSignal?.aborted || attempt === maxAttempts) {
        throw err;
      }

      await new Promise((resolve) => window.setTimeout(resolve, attempt * 350));
    }
  }

  throw lastError;
}

export const supabase = createClient(
  supabaseUrl ?? 'https://placeholder.supabase.co',
  supabaseAnonKey ?? 'placeholder-anon-key',
  {
    auth: {
      flowType: 'pkce',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
    global: {
      fetch: resilientFetch,
    },
  }
);

/**
 * Checks whether the current URL is returning from a Supabase OAuth redirect.
 */
export function hasOAuthCallbackParams(): boolean {
  const search = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  return search.has('code') || hash.includes('access_token=');
}

const RECOVERY_SESSION_KEY = 'armarium:password-recovery';

const SAFE_OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Sign-in was cancelled or denied. Please try again.',
  invalid_request: 'Sign-in request was invalid. Please try again.',
  unauthorized_client: 'This sign-in provider is not authorized.',
  server_error: 'Authentication provider returned an error. Please try again.',
  temporarily_unavailable: 'Authentication service is temporarily unavailable. Please retry shortly.',
  otp_expired: 'This sign-in or recovery link has expired. Request a new one.',
  signup_disabled: 'New account registration is currently disabled.',
  provider_email_needs_verification: 'Please verify your email address with your sign-in provider.',
};

/**
 * Extracts any OAuth redirect error code from either query params or hash fragment,
 * maps it to a fixed safe static message (never echoing untrusted URL text verbatim),
 * and strips error params from the URL.
 */
export function extractOAuthErrorFromUrl(): string | null {
  const searchParams = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.replace(/^#\/?/, '');
  const hashParams = rawHash.includes('=') ? new URLSearchParams(rawHash) : null;

  const errorDescription =
    searchParams.get('error_description') ?? hashParams?.get('error_description');
  const errorCode = (searchParams.get('error_code') ??
    searchParams.get('error') ??
    hashParams?.get('error_code') ??
    hashParams?.get('error') ??
    '')
    .trim()
    .toLowerCase();

  if (!errorDescription && !errorCode) return null;

  window.history.replaceState(null, '', `${window.location.pathname}#/login`);
  return (
    SAFE_OAUTH_ERROR_MESSAGES[errorCode] ??
    'Sign-in could not be completed. Please try again.'
  );
}

/**
 * Persists a tab-scoped boolean marker (no secrets) while a password-recovery
 * session is awaiting a new password so a browser refresh cannot bypass the reset screen.
 */
export function markPasswordRecoveryActive(): void {
  try {
    window.sessionStorage.setItem(RECOVERY_SESSION_KEY, '1');
  } catch {
    // Ignore storage unavailability in restricted browser contexts
  }
}

export function clearPasswordRecoveryActive(): void {
  try {
    window.sessionStorage.removeItem(RECOVERY_SESSION_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

export function isPasswordRecoveryActive(): boolean {
  try {
    return (
      window.sessionStorage.getItem(RECOVERY_SESSION_KEY) === '1' ||
      window.location.hash === '#/reset-password'
    );
  } catch {
    return window.location.hash === '#/reset-password';
  }
}

/**
 * Checks whether the current URL is returning from a Supabase password recovery email link.
 */
export function hasPasswordRecoveryParams(): boolean {
  const search = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.replace(/^#\/?/, '');
  const hashParams = rawHash.includes('=') ? new URLSearchParams(rawHash) : null;
  return search.get('type') === 'recovery' || hashParams?.get('type') === 'recovery';
}

/**
 * Strips temporary OAuth/recovery query or hash parameters from the address bar.
 */
export function cleanOAuthCallbackUrl(targetHash = '#/'): void {
  const search = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  if (
    search.has('code') ||
    search.has('type') ||
    search.has('token_hash') ||
    hash.includes('access_token=') ||
    hash.includes('type=recovery')
  ) {
    window.history.replaceState(null, '', `${window.location.pathname}${targetHash}`);
  }
}
