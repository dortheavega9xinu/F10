import { useState, useEffect, type CSSProperties, type MouseEvent } from 'react';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import { Loader2 } from 'lucide-react';
import {
  auth,
  checkIsAdminUser,
  getUserProfile,
  recordSiteVisitOncePerSession,
} from './firebase';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { LegalPage } from './components/LegalPage';
import { LoginPage } from './components/LoginPage';
import { AdminPanel } from './components/AdminPanel';
import { WorkspaceShell } from './components/WorkspaceShell';
import { getLegalDocument, type LegalSlug } from './data/legalPages';

type RouteState =
  | { type: 'home' }
  | { type: 'login' }
  | { type: 'admin' }
  | { type: 'workspace' }
  | { type: 'legal'; slug: LegalSlug };

const RAILS = Array.from({ length: 10 }, (_, idx) => ({
  id: idx,
  delay: `${(idx * 0.42).toFixed(2)}s`,
  duration: `${5.8 + (idx % 3) * 0.9}s`,
  isAccent: idx === 3 || idx === 6,
}));

function parseHashRoute(): RouteState {
  const cleaned = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase();
  if (cleaned === 'login') return { type: 'login' };
  if (cleaned === 'admin') return { type: 'admin' };
  if (cleaned === 'workspace') return { type: 'workspace' };
  const doc = getLegalDocument(cleaned);
  if (doc) return { type: 'legal', slug: doc.slug };
  return { type: 'home' };
}

export default function App() {
  const [parallax, setParallax] = useState({ x: 0, y: 0 });
  const [route, setRoute] = useState<RouteState>(() =>
    typeof window !== 'undefined' ? parseHashRoute() : { type: 'home' }
  );
  const [user, setUser] = useState<User | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [authReady, setAuthReady] = useState(false);

  useEffect(() => {
    void recordSiteVisitOncePerSession();
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      if (!nextUser) {
        setUser(null);
        setIsAdmin(false);
        setAuthReady(true);
        return;
      }

      const profile = await getUserProfile(nextUser.uid);
      if (profile && profile.status === 'suspended') {
        await signOut(auth).catch(() => {});
        setUser(null);
        setIsAdmin(false);
        setAuthReady(true);
        return;
      }

      const adminStatus = await checkIsAdminUser(nextUser);
      setUser(nextUser);
      setIsAdmin(adminStatus);
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHashRoute());
      window.scrollTo({ top: 0, behavior: 'auto' });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigateHome = () => {
    window.location.hash = '/';
    setRoute({ type: 'home' });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const navigateLogin = () => {
    window.location.hash = '/login';
    setRoute({ type: 'login' });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const navigateAdmin = () => {
    window.location.hash = '/admin';
    setRoute({ type: 'admin' });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const navigateWorkspace = () => {
    window.location.hash = '/workspace';
    setRoute({ type: 'workspace' });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const navigateLegal = (slug: LegalSlug) => {
    window.location.hash = `/${slug}`;
    setRoute({ type: 'legal', slug });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const handleMouseMove = (e: MouseEvent<HTMLElement>) => {
    if (route.type === 'legal' || route.type === 'admin' || route.type === 'workspace') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    setParallax({ x: nx * 18, y: ny * 12 });
  };

  const handleMouseLeave = () => {
    setParallax({ x: 0, y: 0 });
  };

  // Dedicated Member Workspace view (Post, Accounts, Analytics)
  if (route.type === 'workspace') {
    if (!authReady) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC]">
          <Loader2 className="w-5 h-5 text-[#526075] animate-spin" aria-label="Loading" />
        </div>
      );
    }

    if (user) {
      return (
        <WorkspaceShell
          user={user}
          isAdmin={isAdmin}
          onNavigateHome={navigateHome}
          onNavigateAdmin={navigateAdmin}
        />
      );
    }

    return (
      <div className="min-h-screen flex flex-col bg-[#F7F9FC] text-[#0B1220]">
        <Navbar
          onNavigateHome={navigateHome}
          onNavigateLogin={navigateLogin}
          onNavigateAdmin={navigateAdmin}
          onNavigateWorkspace={navigateWorkspace}
          isAdmin={isAdmin}
          userEmail={null}
        />
        <main className="flex-1 flex items-center justify-center px-6 py-16">
          <div className="max-w-[420px] w-full rounded-2xl border border-[#E2E8F0] bg-white p-8 text-center">
            <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
              Sign in required
            </h1>
            <p className="mt-2 text-sm text-[#526075]">
              Log in with your F10 account to access Post, Accounts, and Analytics.
            </p>
            <button
              type="button"
              onClick={navigateLogin}
              className="mt-6 w-full min-h-[42px] rounded-lg bg-[#0B1220] hover:bg-[#1D4ED8] text-sm font-medium text-white transition-colors"
            >
              Go to Login
            </button>
          </div>
        </main>
        <Footer activeSlug={null} onSelectLegal={navigateLegal} />
      </div>
    );
  }

  // Dedicated Admin Panel view
  if (route.type === 'admin') {
    if (!authReady) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC]">
          <Loader2 className="w-5 h-5 text-[#526075] animate-spin" aria-label="Loading" />
        </div>
      );
    }

    if (user && isAdmin) {
      return (
        <AdminPanel
          user={user}
          onNavigateHome={navigateHome}
          onNavigateWorkspace={navigateWorkspace}
        />
      );
    }

    return (
      <div className="min-h-screen flex flex-col bg-[#F7F9FC] text-[#0B1220]">
        <Navbar
          onNavigateHome={navigateHome}
          onNavigateLogin={navigateLogin}
          onNavigateAdmin={navigateAdmin}
          onNavigateWorkspace={navigateWorkspace}
          isAdmin={isAdmin}
          userEmail={user?.email ?? null}
        />
        <main className="flex-1 flex items-center justify-center px-6 py-16">
          <div className="max-w-[420px] w-full rounded-2xl border border-[#E2E8F0] bg-white p-8 text-center">
            <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
              Admin access required
            </h1>
            <p className="mt-2 text-sm text-[#526075]">
              {user
                ? 'This account does not have administrator permissions.'
                : 'Sign in with an administrator account to access F10 Admin.'}
            </p>
            <div className="mt-6 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={user ? navigateWorkspace : navigateLogin}
                className="w-full min-h-[42px] rounded-lg bg-[#0B1220] hover:bg-[#1D4ED8] text-sm font-medium text-white transition-colors"
              >
                {user ? 'Open Workspace' : 'Go to Login'}
              </button>
            </div>
          </div>
        </main>
        <Footer activeSlug={null} onSelectLegal={navigateLegal} />
      </div>
    );
  }

  const activeLegalDoc =
    route.type === 'legal' ? getLegalDocument(route.slug) : null;

  return (
    <div
      id="top"
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      className={`relative min-h-screen flex flex-col bg-[#F7F9FC] text-[#0B1220] ${
        activeLegalDoc ? '' : 'overflow-hidden'
      }`}
    >
      {!activeLegalDoc && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex justify-center transition-transform duration-700 ease-out"
          style={{
            transform: `translate3d(${parallax.x}px, ${parallax.y}px, 0)`,
          }}
        >
          <div className="w-full max-w-[1160px] h-full grid grid-cols-10 px-4">
            {RAILS.map((rail) => (
              <div
                key={rail.id}
                className="relative h-full flex justify-center"
              >
                <div className="w-px h-full bg-[#E2E8F0]/80 relative overflow-hidden">
                  <div
                    className="anim-rail-pulse absolute inset-0"
                    style={
                      {
                        '--rail-delay': rail.delay,
                        '--rail-duration': rail.duration,
                      } as CSSProperties
                    }
                  >
                    <div
                      className={`w-px h-44 ${
                        rail.isAccent
                          ? 'bg-gradient-to-b from-transparent via-[#1D4ED8]/75 to-transparent'
                          : 'bg-gradient-to-b from-transparent via-[#0B1220]/30 to-transparent'
                      }`}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <Navbar
        onNavigateHome={navigateHome}
        onNavigateLogin={navigateLogin}
        onNavigateAdmin={navigateAdmin}
        onNavigateWorkspace={navigateWorkspace}
        isLoginView={route.type === 'login'}
        isAdmin={isAdmin}
        userEmail={user?.email ?? null}
      />

      {route.type === 'login' ? (
        <LoginPage
          user={user}
          isAdmin={isAdmin}
          authReady={authReady}
          onBackHome={navigateHome}
          onOpenAdmin={navigateAdmin}
          onOpenWorkspace={navigateWorkspace}
        />
      ) : activeLegalDoc ? (
        <LegalPage
          document={activeLegalDoc}
          onSelect={navigateLegal}
          onBackHome={navigateHome}
        />
      ) : (
        <main className="relative z-10 flex-1 flex items-center justify-center px-6 py-12">
          <div className="max-w-[920px] mx-auto text-center flex flex-col items-center">
            <h1 className="anim-rise anim-delay-1 font-display font-bold text-[#0B1220] tracking-[-0.045em] leading-[0.98] text-[clamp(3.1rem,9.2vw,8rem)]">
              &ldquo;Automation&rdquo;
            </h1>

            <div
              aria-hidden="true"
              className="anim-line w-16 h-px bg-[#1D4ED8] my-8 sm:my-10"
            />

            <p className="anim-rise anim-delay-2 font-display font-semibold text-[#0B1220]/85 tracking-[-0.025em] leading-[1.2] text-[clamp(1.4rem,3vw,2.5rem)]">
              We took it seriously
            </p>
          </div>
        </main>
      )}

      <Footer
        activeSlug={route.type === 'legal' ? route.slug : null}
        onSelectLegal={navigateLegal}
      />
    </div>
  );
}
