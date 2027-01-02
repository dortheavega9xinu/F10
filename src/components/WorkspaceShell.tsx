import { useState, useEffect, useCallback, useRef } from 'react';
import { signOut, type User } from 'firebase/auth';
import {
  BarChart3,
  Check,
  ImagePlus,
  Layers,
  Link2,
  LogOut,
  Menu,
  RefreshCw,
  Send,
  Shield,
  X,
} from 'lucide-react';
import { auth } from '../firebase';
import {
  fetchPhotoScheduleJobs,
  fetchReelScheduleJobs,
  fetchSealedTokens,
  fetchWorkspaceData,
  hydrateServerTokens,
  pruneOldReelPosts,
  tickPhotoScheduleJob,
  tickReelScheduleJob,
  type FbAccount,
  type FbPage,
  type PhotoQueueJob,
  type ReelQueueJob,
} from '../workspaceApi';
import {
  clearWorkspaceCache,
  isWorkspaceCacheFresh,
  pruneWorkspaceCaches,
  readWorkspaceCache,
  updateCachedPages,
  writeWorkspaceCache,
} from '../workspaceCache';
import { PostSection } from './workspace/PostSection';
import { ImagePostSection } from './workspace/ImagePostSection';
import { PagesSection } from './workspace/PagesSection';
import { AccountsSection } from './workspace/AccountsSection';
import { AnalyticsSection } from './workspace/AnalyticsSection';

export type WorkspaceTab = 'post' | 'images' | 'pages' | 'accounts' | 'analytics';

interface WorkspaceShellProps {
  user: User;
  isAdmin: boolean;
  initialTab?: WorkspaceTab;
  onNavigateHome: () => void;
  onNavigateAdmin: () => void;
}

const NAV_ITEMS: { id: WorkspaceTab; label: string; icon: typeof Send }[] = [
  { id: 'post', label: 'Post', icon: Send },
  { id: 'images', label: 'Image Post', icon: ImagePlus },
  { id: 'pages', label: 'Pages', icon: Layers },
  { id: 'accounts', label: 'Accounts', icon: Link2 },
  { id: 'analytics', label: 'Analytics', icon: BarChart3 },
];

export function WorkspaceShell({
  user,
  isAdmin,
  initialTab = 'post',
  onNavigateHome,
  onNavigateAdmin,
}: WorkspaceShellProps) {
  const [tab, setTab] = useState<WorkspaceTab>(initialTab);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState('');

  const [accounts, setAccounts] = useState<FbAccount[]>(
    () => readWorkspaceCache(user.uid)?.accounts ?? []
  );
  const [pages, setPages] = useState<FbPage[]>(
    () => readWorkspaceCache(user.uid)?.pages ?? []
  );
  const [sealedTokens, setSealedTokens] = useState<Map<string, string>>(() => new Map());
  const [readyTokenHints, setReadyTokenHints] = useState<Map<string, string>>(
    () => readWorkspaceCache(user.uid)?.readyTokenHints ?? new Map()
  );

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? '' : curr));
    }, 3400);
  };

  const syncTokensInBackground = useCallback(
    async (
      cachedAccounts?: FbAccount[],
      cachedPages?: FbPage[]
    ): Promise<Map<string, string>> => {
      try {
        const tokenRecords = await fetchSealedTokens(user.uid);
        const sealedMap = new Map<string, string>();
        for (const rec of tokenRecords) {
          sealedMap.set(rec.fbUserId, rec.sealedToken);
        }
        setSealedTokens(sealedMap);

        const hydrated = await hydrateServerTokens(tokenRecords);
        const hintMap = new Map<string, string>();
        for (const item of hydrated.ready) {
          hintMap.set(item.fbUserId, item.tokenHint);
        }
        setReadyTokenHints(hintMap);

        if (cachedAccounts && cachedPages) {
          writeWorkspaceCache(user.uid, {
            accounts: cachedAccounts,
            pages: cachedPages,
            readyTokenHints: hintMap,
          });
        }
        return hintMap;
      } catch {
        return new Map();
      }
    },
    [user.uid]
  );

  const loadWorkspace = useCallback(
    async (isRefresh = false, toastMsg?: string, forceNetwork = false) => {
      const cached = readWorkspaceCache(user.uid);
      const hasCachedData = Boolean(cached && (cached.accounts.length > 0 || cached.pages.length > 0));

      // Instant render from smart cache when available and fresh (0 redundant Firestore/API reads)
      if (!forceNetwork && isWorkspaceCacheFresh(cached) && cached) {
        setAccounts(cached.accounts);
        setPages(cached.pages);
        setReadyTokenHints(cached.readyTokenHints);
        setLoading(false);
        setRefreshing(false);
        setLoadError('');
        // Only load sealed tokens into memory so publishing stays ready (never persisted in localStorage)
        void syncTokensInBackground();
        if (toastMsg) showToast(toastMsg);
        return;
      }

      if (hasCachedData && cached && !isRefresh) {
        // Stale-while-revalidate: show cached data instantly while refreshing in background
        setAccounts(cached.accounts);
        setPages(cached.pages);
        setReadyTokenHints(cached.readyTokenHints);
        setLoading(false);
        setRefreshing(true);
      } else if (isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      setLoadError('');
      try {
        const [data, tokenRecords] = await Promise.all([
          fetchWorkspaceData(user.uid),
          fetchSealedTokens(user.uid),
        ]);
        setAccounts(data.accounts);
        setPages(data.pages);

        const sealedMap = new Map<string, string>();
        for (const rec of tokenRecords) {
          sealedMap.set(rec.fbUserId, rec.sealedToken);
        }
        setSealedTokens(sealedMap);

        const hydrated = await hydrateServerTokens(tokenRecords);
        const hintMap = new Map<string, string>();
        for (const item of hydrated.ready) {
          hintMap.set(item.fbUserId, item.tokenHint);
        }
        setReadyTokenHints(hintMap);

        writeWorkspaceCache(user.uid, {
          accounts: data.accounts,
          pages: data.pages,
          readyTokenHints: hintMap,
        });

        if (toastMsg) showToast(toastMsg);
      } catch {
        if (!hasCachedData) {
          setLoadError('Unable to load workspace data. Please try refreshing.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user.uid, syncTokensInBackground]
  );

  useEffect(() => {
    void loadWorkspace(false, undefined, false);
  }, [loadWorkspace]);

  // Silent periodic hygiene: remove stale local caches and old post logs (max once per 24h)
  useEffect(() => {
    pruneWorkspaceCaches();
    void pruneOldReelPosts(user.uid);
  }, [user.uid]);

  // Keep latest workspace state in refs for the app-wide automatic queue runner
  const tabRef = useRef<WorkspaceTab>(tab);
  const pagesRef = useRef<FbPage[]>(pages);
  const accountsRef = useRef<FbAccount[]>(accounts);
  const sealedTokensRef = useRef<Map<string, string>>(sealedTokens);
  const bgReelInFlightRef = useRef(false);
  const bgPhotoInFlightRef = useRef(false);
  const bgReelAutoResumedRef = useRef<Set<string>>(new Set());
  const bgPhotoAutoResumedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    tabRef.current = tab;
  }, [tab]);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);
  useEffect(() => {
    sealedTokensRef.current = sealedTokens;
    // Allow one fresh auto-resume attempt if new/refreshed tokens arrived
    if (sealedTokens.size > 0) {
      bgReelAutoResumedRef.current.clear();
      bgPhotoAutoResumedRef.current.clear();
    }
  }, [sealedTokens]);

  // App-wide automatic queue runner: keeps Reel & Photo queues draining even when user is on another tab
  useEffect(() => {
    if (loading) return;
    let cancelled = false;

    const isReelJobReady = (j: ReelQueueJob, now: number): boolean => {
      if (j.pendingCount <= 0) return false;
      if ((j.status === 'queued' || j.status === 'rate_limited') && j.nextAttemptAt <= now) {
        return true;
      }
      if (j.status === 'processing' && (j.processingUntil ?? 0) <= now) {
        return true;
      }
      return false;
    };

    const isPhotoJobReady = (j: PhotoQueueJob, now: number): boolean => {
      if (j.pendingCount <= 0) return false;
      if ((j.status === 'queued' || j.status === 'rate_limited') && j.nextAttemptAt <= now) {
        return true;
      }
      if (j.status === 'processing' && (j.processingUntil ?? 0) <= now) {
        return true;
      }
      return false;
    };

    const tickBackgroundQueues = async () => {
      if (cancelled) return;
      const now = Date.now();

      // Advance Reel queue automatically when user is NOT on the Post tab (PostSection handles it when mounted)
      if (tabRef.current !== 'post' && !bgReelInFlightRef.current) {
        bgReelInFlightRef.current = true;
        try {
          const { jobs } = await fetchReelScheduleJobs();
          if (!cancelled) {
            const ready = jobs.find((j) => isReelJobReady(j, now));
            if (ready) {
              await tickReelScheduleJob(ready.jobId);
            } else {
              const needsToken = jobs.find(
                (j) =>
                  j.pendingCount > 0 &&
                  j.status === 'needs_token' &&
                  !bgReelAutoResumedRef.current.has(j.jobId)
              );
              if (needsToken && sealedTokensRef.current.size > 0) {
                const seen = new Set<string>();
                const accountsForTick: Array<{ fbUserId: string; sealedToken: string }> = [];
                for (const it of needsToken.items) {
                  if (it.status !== 'pending' || !it.fbUserId || seen.has(it.fbUserId)) continue;
                  const sealed = sealedTokensRef.current.get(it.fbUserId);
                  if (sealed) {
                    seen.add(it.fbUserId);
                    accountsForTick.push({ fbUserId: it.fbUserId, sealedToken: sealed });
                  }
                }
                if (accountsForTick.length > 0) {
                  bgReelAutoResumedRef.current.add(needsToken.jobId);
                  await tickReelScheduleJob(needsToken.jobId, accountsForTick);
                }
              }
            }
          }
        } catch {
          // Silent background retry on next interval
        } finally {
          bgReelInFlightRef.current = false;
        }
      }

      if (cancelled) return;

      // Advance Photo queue automatically when user is NOT on the Image Post tab (ImagePostSection handles it when mounted)
      if (tabRef.current !== 'images' && !bgPhotoInFlightRef.current) {
        bgPhotoInFlightRef.current = true;
        try {
          const { jobs } = await fetchPhotoScheduleJobs();
          if (!cancelled) {
            const ready = jobs.find((j) => isPhotoJobReady(j, now));
            if (ready) {
              await tickPhotoScheduleJob(ready.jobId);
            } else {
              const needsToken = jobs.find(
                (j) =>
                  j.pendingCount > 0 &&
                  j.status === 'needs_token' &&
                  !bgPhotoAutoResumedRef.current.has(j.jobId)
              );
              if (needsToken && sealedTokensRef.current.size > 0) {
                const pageMatch = pagesRef.current.find((p) => p.fbPageId === needsToken.pageId);
                const accMatch = pageMatch
                  ? accountsRef.current.find((a) => a.id === pageMatch.accountId)
                  : undefined;
                const fbUserId = accMatch?.fbUserId;
                const sealed = fbUserId ? sealedTokensRef.current.get(fbUserId) : undefined;
                if (fbUserId && sealed) {
                  bgPhotoAutoResumedRef.current.add(needsToken.jobId);
                  await tickPhotoScheduleJob(needsToken.jobId, {
                    fbUserId,
                    sealedToken: sealed,
                  });
                }
              }
            }
          }
        } catch {
          // Silent background retry on next interval
        } finally {
          bgPhotoInFlightRef.current = false;
        }
      }
    };

    const initialKick = window.setTimeout(() => void tickBackgroundQueues(), 1500);
    const pollId = window.setInterval(() => void tickBackgroundQueues(), 20_000);
    return () => {
      cancelled = true;
      window.clearTimeout(initialKick);
      window.clearInterval(pollId);
    };
  }, [loading, user.uid]);

  const handlePagesUpdated = useCallback(
    (nextPages: FbPage[]) => {
      setPages(nextPages);
      updateCachedPages(user.uid, nextPages);
    },
    [user.uid]
  );

  const handleSignOut = async () => {
    clearWorkspaceCache(user.uid);
    await signOut(auth);
    onNavigateHome();
  };

  const activeLabel = NAV_ITEMS.find((i) => i.id === tab)?.label ?? 'Post';

  return (
    <div className="min-h-screen flex bg-[#F7F9FC] text-[#0B1220]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-[248px] shrink-0 flex-col border-r border-[#E2E8F0] bg-white">
        <div className="h-16 px-6 flex items-center border-b border-[#E2E8F0]">
          <button
            type="button"
            onClick={onNavigateHome}
            className="inline-flex flex-col items-start text-left"
          >
            <span className="font-display text-xl font-bold tracking-tight leading-none text-[#0B1220]">
              F10
            </span>
            <span className="mt-1 text-[10px] font-medium text-[#526075] leading-none">
              by Artic Lab
            </span>
          </button>
        </div>

        <nav
          aria-label="Workspace navigation"
          className="flex-1 px-3 py-5 flex flex-col gap-1"
        >
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = id === tab;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                aria-current={active ? 'page' : undefined}
                className={`w-full min-h-[40px] px-3 rounded-lg flex items-center gap-3 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#EEF3F8] text-[#0B1220]'
                    : 'text-[#526075] hover:bg-[#F7F9FC] hover:text-[#0B1220]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}

          {isAdmin && (
            <div className="mt-4 pt-4 border-t border-[#E2E8F0]">
              <button
                type="button"
                onClick={onNavigateAdmin}
                className="w-full min-h-[40px] px-3 rounded-lg flex items-center gap-3 text-sm font-medium text-[#526075] hover:bg-[#F7F9FC] hover:text-[#0B1220] transition-colors whitespace-nowrap shrink-0"
              >
                <Shield className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Admin Panel</span>
              </button>
            </div>
          )}
        </nav>

        <div className="p-4 border-t border-[#E2E8F0]">
          <p className="text-xs font-medium text-[#0B1220] truncate">
            {user.email}
          </p>
          <p className="text-[11px] text-[#64748B] mt-0.5">
            {isAdmin ? 'Administrator' : 'Member'}
          </p>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="mt-3 w-full min-h-[38px] px-3 rounded-lg border border-[#E2E8F0] text-xs font-medium text-[#526075] hover:text-[#0B1220] hover:bg-[#F7F9FC] inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setMobileMenuOpen(false)}
            className="fixed inset-0 bg-[#0B1220]/30 backdrop-blur-[1px]"
          />
          <aside className="relative z-10 w-[260px] max-w-[80vw] bg-white border-r border-[#E2E8F0] flex flex-col">
            <div className="h-16 px-5 flex items-center justify-between border-b border-[#E2E8F0]">
              <div className="flex flex-col">
                <span className="font-display text-xl font-bold leading-none">
                  F10
                </span>
                <span className="mt-1 text-[10px] text-[#526075] leading-none">
                  by Artic Lab
                </span>
              </div>
              <button
                type="button"
                aria-label="Close menu"
                onClick={() => setMobileMenuOpen(false)}
                className="w-10 h-10 inline-flex items-center justify-center rounded-lg text-[#526075] hover:bg-[#EEF3F8]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 flex flex-col gap-1">
              {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
                const active = id === tab;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setTab(id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full min-h-[44px] px-3 rounded-lg flex items-center gap-3 text-sm font-medium ${
                      active
                        ? 'bg-[#EEF3F8] text-[#0B1220]'
                        : 'text-[#526075] hover:bg-[#F7F9FC]'
                    }`}
                  >
                    <Icon className="w-4 h-4" aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onNavigateAdmin();
                  }}
                  className="mt-3 pt-3 border-t border-[#E2E8F0] w-full min-h-[44px] px-3 rounded-lg flex items-center gap-3 text-sm font-medium text-[#526075]"
                >
                  <Shield className="w-4 h-4" aria-hidden="true" />
                  <span>Admin Panel</span>
                </button>
              )}
            </nav>
            <div className="p-4 border-t border-[#E2E8F0]">
              <p className="text-xs font-medium text-[#0B1220] truncate">
                {user.email}
              </p>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="mt-3 w-full min-h-[40px] px-3 rounded-lg border border-[#E2E8F0] text-xs font-medium text-[#526075] inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Sign out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 px-5 lg:px-8 border-b border-[#E2E8F0] bg-white flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open menu"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden w-10 h-10 inline-flex items-center justify-center rounded-lg text-[#0B1220] hover:bg-[#EEF3F8] shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-2 text-sm min-w-0 truncate"
            >
              <button
                type="button"
                onClick={onNavigateHome}
                className="text-[#64748B] hover:text-[#0B1220] whitespace-nowrap shrink-0"
              >
                F10
              </button>
              <span className="text-[#CBD5E1]" aria-hidden="true">/</span>
              <span className="text-[#64748B] whitespace-nowrap shrink-0">
                Workspace
              </span>
              <span className="text-[#CBD5E1]" aria-hidden="true">/</span>
              <span className="font-semibold text-[#0B1220] truncate">
                {activeLabel}
              </span>
            </nav>
          </div>

          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadWorkspace(true, undefined, true)}
            className="min-h-[38px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#526075] hover:text-[#0B1220] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </header>

        <main className="flex-1 p-5 lg:p-8 max-w-[1200px] w-full mx-auto">
          {toast && (
            <div
              role="status"
              className="mb-6 rounded-lg border border-[#DCE3EC] bg-white px-4 py-3 text-sm text-[#0B1220] flex items-center justify-between gap-3"
            >
              <span className="flex items-center gap-2">
                <Check className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
                {toast}
              </span>
              <button
                type="button"
                aria-label="Dismiss message"
                onClick={() => setToast('')}
                className="text-[#64748B] hover:text-[#0B1220]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="mb-6 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]"
            >
              {loadError}
            </div>
          )}

          {loading ? (
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-24 rounded-xl border border-[#E2E8F0] bg-white animate-pulse"
                  />
                ))}
              </div>
              <div className="h-64 rounded-xl border border-[#E2E8F0] bg-white animate-pulse" />
            </div>
          ) : tab === 'post' ? (
            <PostSection
              userId={user.uid}
              accounts={accounts}
              pages={pages}
              sealedTokens={sealedTokens}
              readyTokenHints={readyTokenHints}
              onOpenAccounts={() => setTab('accounts')}
              onReload={(msg) => loadWorkspace(true, msg, true)}
              onNotify={(msg) => showToast(msg)}
            />
          ) : tab === 'images' ? (
            <ImagePostSection
              accounts={accounts}
              pages={pages}
              sealedTokens={sealedTokens}
              readyTokenHints={readyTokenHints}
              onOpenAccounts={() => setTab('accounts')}
              onNotify={(msg) => showToast(msg)}
            />
          ) : tab === 'pages' ? (
            <PagesSection
              userId={user.uid}
              accounts={accounts}
              pages={pages}
              sealedTokens={sealedTokens}
              readyTokenHints={readyTokenHints}
              onPagesUpdated={handlePagesUpdated}
              onOpenAccounts={() => setTab('accounts')}
              onNotify={(msg) => showToast(msg)}
            />
          ) : tab === 'accounts' ? (
            <AccountsSection
              userId={user.uid}
              accounts={accounts}
              pages={pages}
              sealedTokens={sealedTokens}
              readyTokenHints={readyTokenHints}
              onReload={(msg) => loadWorkspace(true, msg, true)}
            />
          ) : (
            <AnalyticsSection
              userId={user.uid}
              accounts={accounts}
              pages={pages}
              sealedTokens={sealedTokens}
              readyTokenHints={readyTokenHints}
              onOpenAccounts={() => setTab('accounts')}
              onReload={(msg) => loadWorkspace(true, msg, true)}
              onNotify={(msg) => showToast(msg)}
            />
          )}
        </main>
      </div>
    </div>
  );
}
