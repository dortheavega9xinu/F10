import { useState, type FormEvent } from 'react';
import {
  signInWithEmailAndPassword,
  signOut,
  type User,
} from 'firebase/auth';
import { ArrowRight, Check, Eye, EyeOff, Loader2, LogOut } from 'lucide-react';
import {
  auth,
  checkEmailExistsInDatabase,
  checkIsAdminUser,
  getUserProfile,
  recordLoginCheck,
  recordSuccessfulLogin,
} from '../firebase';

interface LoginPageProps {
  user: User | null;
  isAdmin: boolean;
  authReady: boolean;
  onBackHome: () => void;
  onOpenAdmin: () => void;
  onOpenWorkspace: () => void;
}

type Step = 'email' | 'password';

function formatAuthError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';

  if (
    code === 'auth/wrong-password' ||
    code === 'auth/invalid-credential' ||
    code === 'auth/user-not-found'
  ) {
    return 'Incorrect password. Please try again.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many failed attempts. Please wait a moment and try again.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Email/password sign-in needs to be enabled in Firebase Console.';
  }
  if (code === 'auth/user-disabled') {
    return 'This account has been disabled.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error. Please check your connection.';
  }
  return 'Could not sign in. Please verify your credentials.';
}

export function LoginPage({
  user,
  isAdmin,
  authReady,
  onBackHome,
  onOpenAdmin,
  onOpenWorkspace,
}: LoginPageProps) {
  const [step, setStep] = useState<Step>('email');
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [shakeKey, setShakeKey] = useState(0);

  const triggerError = (message: string) => {
    setError(message);
    setShakeKey((k) => k + 1);
  };

  const handleEmailSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = email.trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      triggerError('Please enter a valid email address.');
      return;
    }

    setError('');
    setLoading(true);
    void recordLoginCheck();

    try {
      const exists = await checkEmailExistsInDatabase(trimmed);
      if (!exists) {
        triggerError('No account found for this email.');
        return;
      }
      setEmail(trimmed);
      setDirection('forward');
      setStep('password');
    } catch {
      triggerError('Unable to verify email right now. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) {
      triggerError('Please enter your password.');
      return;
    }

    setError('');
    setLoading(true);

    try {
      const cred = await signInWithEmailAndPassword(
        auth,
        email.trim().toLowerCase(),
        password
      );
      const profile = await getUserProfile(cred.user.uid);
      if (profile && profile.status === 'suspended') {
        await signOut(auth);
        triggerError('This account has been suspended by an administrator.');
        return;
      }
      setPassword('');
      void recordSuccessfulLogin();
      const adminFlag = await checkIsAdminUser(cred.user);
      if (adminFlag) {
        onOpenAdmin();
      } else {
        onOpenWorkspace();
      }
    } catch (err) {
      triggerError(formatAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleChangeEmail = () => {
    setError('');
    setPassword('');
    setShowPassword(false);
    setDirection('back');
    setStep('email');
  };

  const handleSignOut = async () => {
    setLoading(true);
    try {
      await signOut(auth);
      setStep('email');
      setPassword('');
      setError('');
    } finally {
      setLoading(false);
    }
  };

  if (!authReady) {
    return (
      <main className="relative z-10 flex-1 flex items-center justify-center px-6 py-12">
        <Loader2 className="w-5 h-5 text-[#526075] animate-spin" aria-label="Loading" />
      </main>
    );
  }

  return (
    <main className="relative z-10 flex-1 flex items-center justify-center px-6 py-12">
      <div className="w-full max-w-[420px]">
        <div className="anim-card-enter rounded-2xl border border-[#E2E8F0] bg-white/92 backdrop-blur-md p-8 sm:p-10 shadow-[0_24px_60px_-28px_rgba(11,18,32,0.12)]">
          {user ? (
            <div className="anim-step-forward text-center flex flex-col items-center">
              <div className="w-11 h-11 rounded-full bg-[#1D4ED8]/10 text-[#1D4ED8] flex items-center justify-center mb-5">
                <Check className="w-5 h-5 stroke-[2.25]" aria-hidden="true" />
              </div>

              <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
                Signed in
              </h1>

              <p className="mt-2 text-sm text-[#526075] break-all">
                {user.email}
              </p>

              <div className="mt-8 w-full flex flex-col gap-3">
                {isAdmin && (
                  <button
                    type="button"
                    onClick={onOpenAdmin}
                    className="w-full min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 text-sm font-semibold text-white bg-[#1D4ED8] hover:bg-[#1E40AF] rounded-lg transition-colors duration-200"
                  >
                    Open Admin Panel
                  </button>
                )}
                <button
                  type="button"
                  onClick={onOpenWorkspace}
                  className="w-full min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 text-sm font-medium text-white bg-[#0B1220] hover:bg-[#1D4ED8] rounded-lg transition-colors duration-200"
                >
                  Open Workspace
                </button>
                <button
                  type="button"
                  onClick={onBackHome}
                  className="w-full min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 text-sm font-medium text-white bg-[#0B1220] hover:bg-[#1D4ED8] rounded-lg transition-colors duration-200"
                >
                  Back to F10
                </button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleSignOut}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-[#526075] hover:text-[#0B1220] border border-[#E2E8F0] hover:bg-[#F7F9FC] rounded-lg transition-colors duration-200 disabled:opacity-60"
                >
                  <LogOut className="w-4 h-4" aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="mb-7">
                <h1 className="font-display text-[28px] font-bold tracking-[-0.03em] text-[#0B1220] leading-tight">
                  Login
                </h1>
                <p className="mt-1.5 text-sm text-[#526075]">
                  {step === 'email'
                    ? 'Enter your email address to continue.'
                    : 'Enter your password to sign in.'}
                </p>

                <div
                  aria-hidden="true"
                  className="mt-5 grid grid-cols-2 gap-2"
                >
                  <div className="h-0.5 rounded-full bg-[#1D4ED8]" />
                  <div
                    className={`h-0.5 rounded-full transition-colors duration-300 ${
                      step === 'password' ? 'bg-[#1D4ED8]' : 'bg-[#E2E8F0]'
                    }`}
                  />
                </div>
              </div>

              {step === 'email' ? (
                <form
                  key="step-email"
                  onSubmit={handleEmailSubmit}
                  noValidate
                  className={direction === 'back' ? 'anim-step-back' : 'anim-step-forward'}
                >
                  <div key={shakeKey} className={error ? 'anim-shake' : ''}>
                    <label
                      htmlFor="login-email"
                      className="block text-sm font-medium text-[#0B1220] mb-2"
                    >
                      Email
                    </label>
                    <input
                      id="login-email"
                      type="email"
                      autoFocus
                      autoComplete="email"
                      required
                      value={email}
                      disabled={loading}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (error) setError('');
                      }}
                      placeholder="name@company.com"
                      className="w-full min-h-[46px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3.5 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none transition-colors disabled:opacity-60"
                    />
                  </div>

                  {error && (
                    <p
                      role="alert"
                      className="mt-3 text-xs font-medium text-[#B91C1C]"
                    >
                      {error}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={loading}
                    className="mt-6 w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-[#0B1220] hover:bg-[#1D4ED8] disabled:bg-[#94A3B8] rounded-lg transition-colors duration-200 whitespace-nowrap shrink-0"
                  >
                    {loading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Checking...</span>
                      </>
                    ) : (
                      <>
                        <span>Continue</span>
                        <ArrowRight className="w-4 h-4" aria-hidden="true" />
                      </>
                    )}
                  </button>
                </form>
              ) : (
                <form
                  key="step-password"
                  onSubmit={handlePasswordSubmit}
                  noValidate
                  className="anim-step-forward"
                >
                  <div className="mb-5 pb-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-[#0B1220] truncate">
                      {email}
                    </span>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={handleChangeEmail}
                      className="text-xs font-medium text-[#1D4ED8] hover:text-[#1E40AF] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      Change
                    </button>
                  </div>

                  <div key={shakeKey} className={error ? 'anim-shake' : ''}>
                    <label
                      htmlFor="login-password"
                      className="block text-sm font-medium text-[#0B1220] mb-2"
                    >
                      Password
                    </label>
                    <div className="relative">
                      <input
                        id="login-password"
                        type={showPassword ? 'text' : 'password'}
                        autoFocus
                        autoComplete="current-password"
                        required
                        value={password}
                        disabled={loading}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (error) setError('');
                        }}
                        placeholder="Enter your password"
                        className="w-full min-h-[46px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] pl-3.5 pr-11 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none transition-colors disabled:opacity-60"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 w-9 h-9 inline-flex items-center justify-center rounded-md text-[#64748B] hover:text-[#0B1220] transition-colors"
                      >
                        {showPassword ? (
                          <EyeOff className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <Eye className="w-4 h-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  {error && (
                    <p
                      role="alert"
                      className="mt-3 text-xs font-medium text-[#B91C1C]"
                    >
                      {error}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={loading}
                    className="mt-6 w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] rounded-lg transition-colors duration-200 whitespace-nowrap shrink-0"
                  >
                    {loading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Signing in...</span>
                      </>
                    ) : (
                      <span>Login</span>
                    )}
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
