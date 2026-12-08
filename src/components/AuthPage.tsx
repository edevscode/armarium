import { useEffect, useState, type FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff } from 'lucide-react';
import { ArmariumMark } from './ArmariumMark';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { STARTER_DRAWER_BLUEPRINTS } from '../lib/cabinetService';

export type AuthMode = 'signin' | 'signup' | 'recovery';

const MIN_PASSWORD_LENGTH = 12;

interface AuthPageProps {
  mode: AuthMode;
  initialError?: string | null;
  onModeChange: (mode: 'signin' | 'signup') => void;
  onRecoveryComplete?: () => void;
  onCancelRecovery?: () => void;
}

function GoogleGlyph({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#4285F4"
        d="M21.805 10.023H12.2v3.955h5.52c-.238 1.27-.963 2.345-2.048 3.065v2.548h3.314c1.94-1.786 3.058-4.416 3.058-7.535 0-.69-.062-1.36-.239-2.033Z"
      />
      <path
        fill="#34A853"
        d="M12.2 22c2.764 0 5.083-.915 6.778-2.48l-3.314-2.548c-.918.615-2.09.98-3.464.98-2.664 0-4.92-1.8-5.726-4.218H3.047v2.63C4.733 19.713 8.194 22 12.2 22Z"
      />
      <path
        fill="#FBBC05"
        d="M6.474 13.734a5.96 5.96 0 0 1-.312-1.9c0-.66.114-1.3.312-1.9V7.303H3.047A9.978 9.978 0 0 0 2 11.834c0 1.613.387 3.14 1.047 4.53l3.427-2.63Z"
      />
      <path
        fill="#EA4335"
        d="M12.2 5.716c1.503 0 2.852.517 3.914 1.531l2.936-2.936C17.278 2.66 14.96 1.667 12.2 1.667 8.194 1.667 4.733 3.954 3.047 7.303l3.427 2.631c.806-2.418 3.062-4.218 5.726-4.218Z"
      />
    </svg>
  );
}

export function AuthPage({
  mode,
  initialError = null,
  onModeChange,
  onRecoveryComplete,
  onCancelRecovery,
}: AuthPageProps) {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [notice, setNotice] = useState<string | null>(null);

  const isRecovery = mode === 'recovery';

  useEffect(() => {
    if (initialError) {
      setError(initialError);
    }
  }, [initialError]);

  const switchMode = (nextMode: 'signin' | 'signup') => {
    setError(null);
    setNotice(null);
    onModeChange(nextMode);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);

    if (!isSupabaseConfigured) {
      setError('Authentication service is not configured.');
      return;
    }

    if (isRecovery) {
      if (password.length < MIN_PASSWORD_LENGTH) {
        setError(`Use at least ${MIN_PASSWORD_LENGTH} characters for your new password.`);
        return;
      }
      if (confirmPassword !== password) {
        setError('Passwords do not match.');
        return;
      }

      setIsLoading(true);
      try {
        const { error: updateError } = await supabase.auth.updateUser({ password });
        if (updateError) {
          setError(updateError.message || 'Could not update password.');
        } else {
          setPassword('');
          setConfirmPassword('');
          onRecoveryComplete?.();
        }
      } catch {
        setError('Unable to reach authentication service. Please try again.');
      } finally {
        setIsLoading(false);
      }
      return;
    }

    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setError('Enter your email address and password to continue.');
      return;
    }

    if (mode === 'signup') {
      if (password.length < MIN_PASSWORD_LENGTH) {
        setError(`Use at least ${MIN_PASSWORD_LENGTH} characters for your password.`);
        return;
      }
      if (confirmPassword !== password) {
        setError('Passwords do not match.');
        return;
      }
    }

    setIsLoading(true);
    try {
      if (mode === 'signin') {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });
        if (signInError) {
          setError(signInError.message);
        }
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            emailRedirectTo: window.location.origin,
            data: fullName.trim() ? { full_name: fullName.trim() } : undefined,
          },
        });
        if (signUpError) {
          setError(signUpError.message);
        } else if (!data.session) {
          setNotice(
            'Cabinet created. Check your inbox to confirm your email address, then sign in.'
          );
          setPassword('');
          setConfirmPassword('');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach authentication service.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleGoogleAuth = async () => {
    setError(null);
    setNotice(null);

    if (!isSupabaseConfigured) {
      setError('Supabase environment variables are missing in .env.');
      return;
    }

    setIsGoogleLoading(true);
    try {
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });
      if (oauthError) {
        setError(oauthError.message);
        setIsGoogleLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start Google sign-in.');
      setIsGoogleLoading(false);
    }
  };

  const handleForgotPassword = async () => {
    setError(null);
    setNotice(null);

    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Enter your email address first, then click Forgot password.');
      return;
    }

    setIsLoading(true);
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: window.location.origin,
      });
      if (resetError) {
        setError(resetError.message);
      } else {
        setNotice(`Password reset link sent to ${cleanEmail}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send reset link.');
    } finally {
      setIsLoading(false);
    }
  };

  const busy = isLoading || isGoogleLoading;

  const inputClass =
    'mt-1.5 block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 px-3 text-[13.5px] text-ink placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60';
  const labelClass =
    'block font-mono text-[10px] font-medium tracking-[0.14em] text-ink-secondary uppercase';

  return (
    <div className="flex min-h-dvh flex-col bg-cabinet text-ink">
      {/* Top Architectural Masthead */}
      <header className="border-b border-rule-strong bg-folio">
        <div className="mx-auto flex h-12 max-w-[1440px] items-center justify-between px-3 sm:h-14 sm:px-4 md:px-8">
          <div className="flex items-center gap-2 sm:gap-2.5">
            <ArmariumMark className="h-[18px] w-[18px] text-ink sm:h-[20px] sm:w-[20px]" />
            <span className="text-[12px] font-semibold tracking-[0.16em] text-ink sm:text-[13px] sm:tracking-[0.22em]">
              ARMARIUM
            </span>
          </div>
          <span className="font-mono text-[9.5px] tracking-[0.12em] text-ink-muted uppercase sm:text-[10px] sm:tracking-[0.16em]">
            Personal Digital Cabinet
          </span>
        </div>
      </header>

      {/* Main Split Architectural Frame */}
      <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
        {/* Left: Closed Cabinet Elevation (Desktop lg+) */}
        <section
          aria-label="Armarium cabinet overview"
          className="hidden flex-col justify-between border-r border-rule-strong bg-cabinet px-10 py-12 lg:flex xl:px-14"
        >
          <div>
            <p className="font-mono text-[10.5px] tracking-[0.18em] text-sienna uppercase">
              Private Archive · 06 Starter Drawers
            </p>
            <h1 className="mt-3 max-w-[16ch] font-serif text-[38px] leading-[1.12] font-medium tracking-[-0.015em] text-ink xl:text-[44px]">
              One quiet cabinet for everything you keep.
            </h1>
            <p className="mt-4 max-w-[44ch] text-[14px] leading-relaxed text-ink-secondary">
              Organize your drawers, nest folders as deeply as you want, and store records with your
              own labels in one private archive.
            </p>
          </div>

          {/* Architectural Closed Cabinet Diagram */}
          <div className="my-10 border border-rule-strong bg-well p-2">
            <div className="grid grid-cols-2 gap-1.5">
              {STARTER_DRAWER_BLUEPRINTS.map((drawer) => (
                <div
                  key={drawer.code}
                  className="drawer-fascia border border-rule bg-drawer px-4 py-3.5"
                >
                  <div className="flex items-center justify-between font-mono text-[10px] text-ink-muted">
                    <span>{drawer.code}</span>
                    <span className="tracking-[0.12em] uppercase">Sealed</span>
                  </div>
                  <div className="mt-2 text-[12px] font-semibold tracking-[0.15em] text-ink uppercase">
                    {drawer.label}
                  </div>
                  <div className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                    {drawer.subtitle}
                  </div>
                  <div className="mt-3 flex justify-center">
                    <span className="block h-[2px] w-8 bg-rule-strong" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-rule pt-4 font-mono text-[10px] tracking-[0.14em] text-ink-muted uppercase">
            <span>ARMARIUM ARCHIVE</span>
            <span>PRIVATE PER-USER STORAGE</span>
          </div>
        </section>

        {/* Right: Access Folio */}
        <section
          aria-label={
            isRecovery ? 'Set new password' : mode === 'signin' ? 'Sign in' : 'Create account'
          }
          className="flex flex-1 flex-col justify-between bg-folio px-4 py-5 sm:px-8 sm:py-8 md:py-12 lg:px-14"
        >
          <div className="mx-auto my-auto w-full max-w-[400px] animate-folio">
            {/* Mode Switcher (hidden during password recovery) */}
            {!isRecovery && (
              <div
                className="grid grid-cols-2 border border-rule bg-drawer p-0.5"
                role="tablist"
                aria-label="Authentication mode"
              >
                <button
                  type="button"
                  role="tab"
                  disabled={busy}
                  aria-selected={mode === 'signin'}
                  onClick={() => switchMode('signin')}
                  className={`py-2 font-mono text-[11px] font-medium tracking-[0.12em] uppercase transition-colors ${
                    mode === 'signin'
                      ? 'bg-folio text-ink shadow-[inset_0_-2px_0_#8F3F27]'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  disabled={busy}
                  aria-selected={mode === 'signup'}
                  onClick={() => switchMode('signup')}
                  className={`py-2 font-mono text-[11px] font-medium tracking-[0.12em] uppercase transition-colors ${
                    mode === 'signup'
                      ? 'bg-folio text-ink shadow-[inset_0_-2px_0_#8F3F27]'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  Create Cabinet
                </button>
              </div>
            )}

            <div className={isRecovery ? '' : 'mt-5 sm:mt-7'}>
              {isRecovery && (
                <p className="font-mono text-[10px] font-medium tracking-[0.18em] text-sienna uppercase">
                  Password Recovery
                </p>
              )}
              <h2 className="mt-1 font-serif text-[24px] leading-tight font-medium tracking-[-0.01em] text-ink sm:text-[31px]">
                {isRecovery
                  ? 'Set a new password'
                  : mode === 'signin'
                    ? 'Open your cabinet'
                    : 'Create your cabinet'}
              </h2>
              <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary sm:mt-1.5 sm:text-[13.5px]">
                {isRecovery
                  ? `Choose a new password with at least ${MIN_PASSWORD_LENGTH} characters before entering your cabinet.`
                  : mode === 'signin'
                    ? 'Sign in to access your drawers, folders, and stored records.'
                    : 'Create a private Armarium archive synced to your account.'}
              </p>
            </div>

            {/* Google OAuth Button */}
            {!isRecovery && (
              <>
                <div className="mt-4 sm:mt-6">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleGoogleAuth}
                    className="flex h-10 w-full items-center justify-center gap-2.5 rounded-[2px] border border-rule-strong bg-drawer px-4 text-[13px] font-medium text-ink transition-colors hover:border-ink hover:bg-drawer-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-sienna focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60 sm:h-11 sm:text-[13.5px]"
                  >
                    <GoogleGlyph className="h-[17px] w-[17px] shrink-0" />
                    <span>
                      {isGoogleLoading
                        ? 'Redirecting to Google...'
                        : mode === 'signin'
                          ? 'Continue with Google'
                          : 'Sign up with Google'}
                    </span>
                  </button>
                </div>

                <div className="my-4 flex items-center gap-3 sm:my-6">
                  <div className="h-px flex-1 bg-rule" />
                  <span className="font-mono text-[10px] tracking-[0.16em] text-ink-muted uppercase">
                    Or with email
                  </span>
                  <div className="h-px flex-1 bg-rule" />
                </div>
              </>
            )}

            {isRecovery && <div className="mt-4 sm:mt-6" />}

            {error && (
              <div
                role="alert"
                className="mb-4 border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
              >
                {error}
              </div>
            )}

            {notice && (
              <div className="mb-4 border border-sage/40 bg-sage/10 px-3.5 py-2.5 text-[12.5px] text-sage">
                {notice}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4" noValidate>
              {mode === 'signup' && (
                <div>
                  <label htmlFor="auth-name" className={labelClass}>
                    Full Name
                  </label>
                  <input
                    id="auth-name"
                    type="text"
                    autoComplete="name"
                    disabled={busy}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Full name"
                    className={inputClass}
                  />
                </div>
              )}

              {!isRecovery && (
                <div>
                  <label htmlFor="auth-email" className={labelClass}>
                    Email Address
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    autoComplete="email"
                    disabled={busy}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="Email address"
                    className={`${inputClass} font-mono text-[13px]`}
                  />
                </div>
              )}

              <div>
                <div className="flex items-center justify-between">
                  <label htmlFor="auth-password" className={labelClass}>
                    {isRecovery ? 'New Password' : 'Password'}
                  </label>
                  {mode === 'signin' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleForgotPassword}
                      className="font-mono text-[10px] tracking-[0.06em] text-ink-muted underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna disabled:opacity-50"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="relative mt-1.5">
                  <input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                    disabled={busy}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={isRecovery ? 'New password' : 'Password'}
                    className="block h-10 w-full rounded-[2px] border border-rule bg-drawer/55 pr-10 pl-3 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-ink-muted transition-colors focus:border-ink focus:bg-folio focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute top-1/2 right-2.5 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" strokeWidth={1.6} />
                    ) : (
                      <Eye className="h-4 w-4" strokeWidth={1.6} />
                    )}
                  </button>
                </div>
                {(mode === 'signup' || isRecovery) && (
                  <p className="mt-1 font-mono text-[10px] text-ink-muted">
                    Minimum {MIN_PASSWORD_LENGTH} characters
                  </p>
                )}
              </div>

              {(mode === 'signup' || isRecovery) && (
                <div>
                  <label htmlFor="auth-confirm" className={labelClass}>
                    Confirm Password
                  </label>
                  <input
                    id="auth-confirm"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={busy}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Confirm password"
                    className={`${inputClass} font-mono text-[13px] placeholder:font-sans`}
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-[2px] bg-ink px-4 text-[13px] font-medium tracking-[0.04em] text-folio transition-colors hover:bg-[#2E2B26] focus:outline-none focus-visible:ring-2 focus-visible:ring-sienna focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span>
                  {isLoading
                    ? isRecovery
                      ? 'Updating password...'
                      : mode === 'signin'
                        ? 'Opening cabinet...'
                        : 'Creating cabinet...'
                    : isRecovery
                      ? 'Update Password'
                      : mode === 'signin'
                        ? 'Open Cabinet'
                        : 'Create Cabinet'}
                </span>
                {!isLoading && <ArrowRight className="h-4 w-4" strokeWidth={1.75} />}
              </button>
            </form>

            {isRecovery ? (
              <p className="mt-6 text-center text-[12.5px] text-ink-secondary">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onCancelRecovery}
                  className="font-medium text-ink underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna"
                >
                  Cancel and return to sign in
                </button>
              </p>
            ) : (
              <p className="mt-6 text-center text-[12.5px] text-ink-secondary">
                {mode === 'signin' ? (
                  <>
                    New to Armarium?{' '}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => switchMode('signup')}
                      className="font-medium text-ink underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna"
                    >
                      Create a cabinet
                    </button>
                  </>
                ) : (
                  <>
                    Already have a cabinet?{' '}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => switchMode('signin')}
                      className="font-medium text-ink underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna"
                    >
                      Sign in
                    </button>
                  </>
                )}
              </p>
            )}
          </div>

          <div className="mx-auto mt-6 flex w-full max-w-[400px] items-center justify-between border-t border-rule pt-3 font-mono text-[9.5px] tracking-[0.12em] text-ink-muted uppercase sm:mt-10 sm:pt-4 sm:text-[10px]">
            <span>ARMARIUM</span>
            <span>PROTECTED BY SUPABASE AUTH</span>
          </div>
        </section>
      </main>
    </div>
  );
}
