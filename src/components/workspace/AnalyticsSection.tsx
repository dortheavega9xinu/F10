import { useState, useMemo, useEffect, useRef, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  Clock,
  ExternalLink,
  Film,
  Link2,
  Loader2,
  PauseCircle,
  Pencil,
  RefreshCw,
  Search,
  ShieldAlert,
  Tag,
  X,
  XCircle,
} from 'lucide-react';
import { CustomSelect, type SelectDotTone } from '../ui/CustomSelect';
import { PageAvatar } from '../ui/PageAvatar';
import { PagePostsPanel } from './PagePostsPanel';
import {
  checkScheduledReelStatuses,
  fetchReelPosts,
  MetaTokenError,
  saveSyncedMetaAccount,
  syncSavedMetaAccount,
  updateFbAccountStatus,
  updateFbPage,
  updateReelPostStatus,
  type FbAccount,
  type FbPage,
  type FbPageStatus,
  type ReelPost,
} from '../../workspaceApi';

interface AnalyticsSectionProps {
  userId: string;
  accounts: FbAccount[];
  pages: FbPage[];
  sealedTokens: Map<string, string>;
  readyTokenHints: Map<string, string>;
  onOpenAccounts: () => void;
  onReload: (toast?: string) => Promise<void>;
  onNotify?: (toast: string) => void;
}

type ScopeMode = 'all' | 'account' | 'page';
type PageStatusFilter = 'all' | FbPageStatus;
type ChartMetric = 'views30d' | 'reach30d' | 'followers' | 'engagementRate';
type SortKey = 'name' | 'followers' | 'reach30d' | 'views30d' | 'engagementRate' | 'reelsCount';
type SortDir = 'asc' | 'desc';

function formatCompact(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toLocaleString();
}

function formatSynced(ts: { toDate: () => Date } | null | undefined): string {
  if (!ts) return '—';
  try {
    return ts.toDate().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '—';
  }
}

function formatRelativeTime(ts: { toDate: () => Date } | null | undefined): string {
  if (!ts) return 'Just now';
  try {
    return ts.toDate().toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

function formatUnixTime(unixSec: number): string {
  try {
    return new Date(unixSec * 1000).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

function StatusBadgeText({ status }: { status: FbPageStatus }) {
  if (status === 'active') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#15803D]">
        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Active</span>
      </span>
    );
  }
  if (status === 'paused') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#B45309]">
        <PauseCircle className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Paused</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#B91C1C]">
      <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
      <span>Restricted</span>
    </span>
  );
}

function SortIcon({
  column,
  activeKey,
  dir,
}: {
  column: SortKey;
  activeKey: SortKey;
  dir: SortDir;
}) {
  if (activeKey !== column) {
    return <ArrowUpDown className="w-3 h-3 opacity-45 shrink-0" aria-hidden="true" />;
  }
  return dir === 'asc' ? (
    <ArrowUp className="w-3 h-3 text-[#1D4ED8] shrink-0" aria-hidden="true" />
  ) : (
    <ArrowDown className="w-3 h-3 text-[#1D4ED8] shrink-0" aria-hidden="true" />
  );
}

export function AnalyticsSection({
  userId,
  accounts,
  pages,
  sealedTokens,
  readyTokenHints,
  onOpenAccounts,
  onReload,
  onNotify,
}: AnalyticsSectionProps) {
  const [scope, setScope] = useState<ScopeMode>('all');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [selectedPageId, setSelectedPageId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<PageStatusFilter>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [chartMetric, setChartMetric] = useState<ChartMetric>('views30d');
  const [sortKey, setSortKey] = useState<SortKey>('views30d');
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  // Live sync state
  const [syncingInsights, setSyncingInsights] = useState(false);
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);

  // Real F10 publishing activity logs
  const [reelPosts, setReelPosts] = useState<ReelPost[]>([]);
  const [loadingPosts, setLoadingPosts] = useState(false);
  const [checkingScheduled, setCheckingScheduled] = useState(false);
  const checkedSchedSigRef = useRef<string>('');
  const lastSchedCheckRef = useRef<number>(0);

  // Edit Page Metrics Modal
  const [editingPage, setEditingPage] = useState<FbPage | null>(null);
  const [editStatus, setEditStatus] = useState<FbPageStatus>('active');
  const [editFollowers, setEditFollowers] = useState('0');
  const [editReach, setEditReach] = useState('0');
  const [editViews, setEditViews] = useState('0');
  const [editEngagement, setEditEngagement] = useState('0');
  const [editReels, setEditReels] = useState('0');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');

  // Individual Page Posts, Views & Restrictions Modal
  const [inspectingPage, setInspectingPage] = useState<FbPage | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingPosts(true);
    void fetchReelPosts(userId)
      .then((list) => {
        if (active) setReelPosts(list);
      })
      .catch(() => {
        // Keep Analytics usable even if post history read fails
      })
      .finally(() => {
        if (active) setLoadingPosts(false);
      });
    return () => {
      active = false;
    };
  }, [userId]);

  const accountNameById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  const syncScheduledReelStatuses = async (rows: ReelPost[], force = false) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const candidates = rows.filter(
      (r) =>
        r.status === 'scheduled' &&
        Boolean(r.videoId) &&
        Boolean(r.fbPageId) &&
        (force || !r.scheduledPublishTime || r.scheduledPublishTime <= nowSec + 120)
    );
    if (candidates.length === 0) return;

    const accountsPayload: Array<{ fbUserId: string; sealedToken?: string }> = [];
    const seenFbUsers = new Set<string>();
    const itemsPayload: Array<{
      postId: string;
      videoId: string;
      fbPageId: string;
      fbUserId: string;
      scheduledPublishTime?: number;
    }> = [];

    for (const row of candidates.slice(0, 25)) {
      const acc = accountNameById.get(row.accountId);
      const fbUserId = acc?.fbUserId;
      if (!fbUserId || !row.videoId) continue;
      if (!seenFbUsers.has(fbUserId)) {
        seenFbUsers.add(fbUserId);
        const sealed = sealedTokens.get(fbUserId);
        accountsPayload.push(sealed ? { fbUserId, sealedToken: sealed } : { fbUserId });
      }
      itemsPayload.push({
        postId: row.id,
        videoId: row.videoId,
        fbPageId: row.fbPageId,
        fbUserId,
        ...(row.scheduledPublishTime ? { scheduledPublishTime: row.scheduledPublishTime } : {}),
      });
    }

    if (itemsPayload.length === 0) return;

    const signature = itemsPayload
      .map((it) => `${it.postId}:${it.scheduledPublishTime ?? 'none'}`)
      .sort()
      .join('|');
    if (
      !force &&
      checkedSchedSigRef.current === signature &&
      Date.now() - lastSchedCheckRef.current < 60_000
    ) {
      return;
    }

    checkedSchedSigRef.current = signature;
    lastSchedCheckRef.current = Date.now();
    if (force) setCheckingScheduled(true);

    try {
      const updates = await checkScheduledReelStatuses({
        accounts: accountsPayload,
        items: itemsPayload,
      });
      if (updates.length === 0) return;

      const byId = new Map(rows.map((r) => [r.id, r]));
      const patchMap = new Map<
        string,
        { status: 'scheduled' | 'published'; scheduledPublishTime?: number; permalinkUrl?: string }
      >();
      let publishedCount = 0;

      for (const u of updates) {
        const current = byId.get(u.postId);
        if (!current) continue;
        const statusChanged = u.status === 'published' && current.status === 'scheduled';
        const schedChanged =
          Boolean(u.scheduledPublishTime) &&
          u.scheduledPublishTime !== current.scheduledPublishTime;
        const linkChanged =
          Boolean(u.permalinkUrl) && u.permalinkUrl !== current.permalinkUrl;
        if (!statusChanged && !schedChanged && !linkChanged) continue;

        if (statusChanged) publishedCount += 1;
        const nextScheduled = u.scheduledPublishTime ?? current.scheduledPublishTime;
        const nextLink = u.permalinkUrl ?? current.permalinkUrl;

        patchMap.set(u.postId, {
          status: u.status,
          ...(nextScheduled ? { scheduledPublishTime: nextScheduled } : {}),
          ...(nextLink ? { permalinkUrl: nextLink } : {}),
        });

        await updateReelPostStatus(userId, u.postId, {
          status: u.status,
          ...(nextScheduled ? { scheduledPublishTime: nextScheduled } : {}),
          ...(nextLink ? { permalinkUrl: nextLink } : {}),
        }).catch(() => {});
      }

      if (patchMap.size > 0) {
        setReelPosts((prev) =>
          prev.map((item) => {
            const p = patchMap.get(item.id);
            return p ? { ...item, ...p } : item;
          })
        );
        if (publishedCount > 0) {
          onNotify?.(
            `${publishedCount} scheduled Reel${publishedCount === 1 ? ' is' : 's are'} now Published on Facebook.`
          );
        }
      }
    } catch {
      // Non-fatal
    } finally {
      if (force) setCheckingScheduled(false);
    }
  };

  useEffect(() => {
    if (loadingPosts || accounts.length === 0) return;
    if (!reelPosts.some((r) => r.status === 'scheduled' && Boolean(r.videoId))) return;
    void syncScheduledReelStatuses(reelPosts, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reelPosts, loadingPosts, accounts.length, sealedTokens]);

  const pageById = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);

  const allTags = useMemo(() => {
    const map = new Map<string, string>();
    for (const pg of pages) {
      for (const t of pg.tags ?? []) {
        const key = t.toLowerCase();
        if (!map.has(key)) map.set(key, t);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [pages]);

  const effectiveTagFilter =
    tagFilter === 'all' ||
    tagFilter === '__untagged__' ||
    allTags.some((t) => t.toLowerCase() === tagFilter.toLowerCase())
      ? tagFilter
      : 'all';

  // Resolve default selections cleanly when switching modes
  const effectiveAccountId =
    selectedAccountId && accountNameById.has(selectedAccountId)
      ? selectedAccountId
      : accounts[0]?.id ?? '';

  const effectivePageId =
    selectedPageId && pages.some((p) => p.id === selectedPageId)
      ? selectedPageId
      : pages[0]?.id ?? '';

  const scopedPages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const tagLower = effectiveTagFilter.toLowerCase();
    const filtered = pages.filter((page) => {
      if (scope === 'account' && effectiveAccountId && page.accountId !== effectiveAccountId) {
        return false;
      }
      if (scope === 'page' && effectivePageId && page.id !== effectivePageId) {
        return false;
      }
      if (statusFilter !== 'all' && page.status !== statusFilter) {
        return false;
      }
      if (effectiveTagFilter === '__untagged__') {
        if ((page.tags ?? []).length > 0) return false;
      } else if (effectiveTagFilter !== 'all') {
        const hasTag = (page.tags ?? []).some((t) => t.toLowerCase() === tagLower);
        if (!hasTag) return false;
      }
      if (q) {
        const accName = accountNameById.get(page.accountId)?.name ?? '';
        const tagsText = (page.tags ?? []).join(' ');
        const haystack = `${page.name} ${page.handle ?? ''} ${page.category} ${accName} ${tagsText}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortKey === 'name') {
        return sortDir === 'asc'
          ? a.name.localeCompare(b.name)
          : b.name.localeCompare(a.name);
      }
      const diff = a[sortKey] - b[sortKey];
      return sortDir === 'asc' ? diff : -diff;
    });

    return filtered;
  }, [
    pages,
    scope,
    effectiveAccountId,
    effectivePageId,
    statusFilter,
    effectiveTagFilter,
    searchQuery,
    accountNameById,
    sortKey,
    sortDir,
  ]);

  const scopedPageIdSet = useMemo(
    () => new Set(scopedPages.map((p) => p.id)),
    [scopedPages]
  );

  const scopedPosts = useMemo(() => {
    return reelPosts.filter((post) => {
      if (scopedPages.length === 0) return false;
      if (scopedPageIdSet.has(post.pageDocId)) return true;
      // Fallback match by account when scope is account/all and page was removed
      if (scope === 'account' && post.accountId === effectiveAccountId && statusFilter === 'all' && effectiveTagFilter === 'all' && !searchQuery.trim()) {
        return true;
      }
      if (scope === 'all' && statusFilter === 'all' && effectiveTagFilter === 'all' && !searchQuery.trim()) {
        return true;
      }
      return false;
    });
  }, [
    reelPosts,
    scopedPages.length,
    scopedPageIdSet,
    scope,
    effectiveAccountId,
    statusFilter,
    effectiveTagFilter,
    searchQuery,
  ]);

  const postStats = useMemo(() => {
    let published = 0;
    let scheduled = 0;
    let draft = 0;
    let failed = 0;
    for (const p of scopedPosts) {
      if (p.status === 'published') published += 1;
      else if (p.status === 'scheduled') scheduled += 1;
      else if (p.status === 'draft') draft += 1;
      else failed += 1;
    }
    const attempts = published + scheduled + failed;
    const successRate =
      attempts > 0 ? Math.round(((published + scheduled) / attempts) * 100) : null;
    return { total: scopedPosts.length, published, scheduled, draft, failed, successRate };
  }, [scopedPosts]);

  const aggregates = useMemo(() => {
    const totalFollowers = scopedPages.reduce((sum, p) => sum + p.followers, 0);
    const totalReach = scopedPages.reduce((sum, p) => sum + p.reach30d, 0);
    const totalViews = scopedPages.reduce((sum, p) => sum + p.views30d, 0);
    const totalReels = scopedPages.reduce((sum, p) => sum + p.reelsCount, 0);
    // Use non-zero weighted average if possible, or mean across selected pages
    const engPages = scopedPages.filter((p) => p.engagementRate > 0);
    const avgEngagement =
      engPages.length > 0
        ? engPages.reduce((sum, p) => sum + p.engagementRate, 0) / engPages.length
        : 0;
    const activeCount = scopedPages.filter((p) => p.status === 'active').length;
    const pausedCount = scopedPages.filter((p) => p.status === 'paused').length;
    const restrictedCount = scopedPages.filter((p) => p.status === 'restricted').length;

    return {
      totalFollowers,
      totalReach,
      totalViews,
      totalReels,
      avgEngagement,
      activeCount,
      pausedCount,
      restrictedCount,
      hasAnyInsights: totalReach > 0 || totalViews > 0,
    };
  }, [scopedPages]);

  const chartData = useMemo(() => {
    const sorted = [...scopedPages].sort((a, b) => b[chartMetric] - a[chartMetric]);
    const top = sorted.slice(0, 8);
    const maxVal = Math.max(
      chartMetric === 'engagementRate' ? 0.1 : 1,
      ...top.map((p) => p[chartMetric])
    );
    return { items: top, maxVal };
  }, [scopedPages, chartMetric]);

  const syncableAccounts = useMemo(() => {
    const targets =
      scope === 'account' && effectiveAccountId
        ? accounts.filter((a) => a.id === effectiveAccountId)
        : scope === 'page' && effectivePageId
        ? (() => {
            const pg = pageById.get(effectivePageId);
            return pg ? accounts.filter((a) => a.id === pg.accountId) : [];
          })()
        : accounts;
    return targets.filter(
      (a) => a.fbUserId && (readyTokenHints.has(a.fbUserId) || sealedTokens.has(a.fbUserId))
    );
  }, [scope, effectiveAccountId, effectivePageId, accounts, pageById, readyTokenHints, sealedTokens]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  const handleSyncInsights = async () => {
    if (syncableAccounts.length === 0) {
      setSyncWarnings([
        'No active stored token found for the current selection. Reconnect the account in Accounts to refresh Meta insights.',
      ]);
      return;
    }

    setSyncingInsights(true);
    setSyncWarnings([]);
    const collectedWarnings: string[] = [];
    let syncedAccCount = 0;
    let updatedPagesCount = 0;

    try {
      for (const account of syncableAccounts) {
        const fbUserId = account.fbUserId;
        if (!fbUserId) continue;
        try {
          const syncResult = await syncSavedMetaAccount({
            fbUserId,
            sealedToken: sealedTokens.get(fbUserId),
          });
          const saved = await saveSyncedMetaAccount({
            userId,
            syncResult,
            customLabel: account.name,
            existingAccount: account,
            existingPages: pages,
          });
          syncedAccCount += 1;
          updatedPagesCount += saved.syncedPagesCount;
          for (const w of syncResult.warnings) {
            collectedWarnings.push(`${account.name}: ${w}`);
          }
        } catch (err) {
          if (err instanceof MetaTokenError && err.tokenIssue) {
            try {
              await updateFbAccountStatus(userId, account.id, 'token_expiring');
            } catch {
              // Non-fatal
            }
          }
          collectedWarnings.push(
            `${account.name}: ${err instanceof Error ? err.message : 'Sync failed.'}`
          );
        }
      }

      setSyncWarnings(collectedWarnings);
      if (syncedAccCount > 0) {
        const msg = `Synced insights for ${updatedPagesCount} page(s) across ${syncedAccCount} account(s).`;
        await onReload(msg);
        onNotify?.(msg);
      } else {
        await onReload();
      }
    } finally {
      setSyncingInsights(false);
    }
  };

  const openEditModal = (page: FbPage) => {
    setEditingPage(page);
    setEditStatus(page.status);
    setEditFollowers(String(page.followers));
    setEditReach(String(page.reach30d));
    setEditViews(String(page.views30d));
    setEditEngagement(String(page.engagementRate));
    setEditReels(String(page.reelsCount));
    setEditError('');
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingPage) return;
    setSavingEdit(true);
    setEditError('');
    try {
      await updateFbPage(userId, editingPage.id, {
        status: editStatus,
        followers: Number(editFollowers) || 0,
        reach30d: Number(editReach) || 0,
        views30d: Number(editViews) || 0,
        engagementRate: Number(editEngagement) || 0,
        reelsCount: Number(editReels) || 0,
      });
      const name = editingPage.name;
      setEditingPage(null);
      await onReload(`Updated stats for ${name}.`);
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : 'Could not save page stats. Please try again.'
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const scopeLabel =
    scope === 'all'
      ? `All ${accounts.length} account(s) · ${scopedPages.length} page(s)`
      : scope === 'account'
      ? `${accountNameById.get(effectiveAccountId)?.name ?? 'Select account'} · ${scopedPages.length} page(s)`
      : scopedPages[0]?.name ?? 'Select page';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
            Analytics
          </h1>
          <p className="mt-1 text-sm text-[#526075]">
            Live 28-day Meta Page insights paired with real F10 publishing performance.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs font-mono text-[#64748B] tabular-nums whitespace-nowrap">
            {scopeLabel}
          </span>
          {accounts.length > 0 && (
            <button
              type="button"
              disabled={syncingInsights}
              onClick={() => void handleSyncInsights()}
              className="min-h-[38px] px-3.5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {syncingInsights ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{syncingInsights ? 'Syncing...' : 'Sync Insights'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Sync warnings */}
      {syncWarnings.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 text-xs text-[#92400E] flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" aria-hidden="true" />
            <ul className="space-y-1 min-w-0">
              {syncWarnings.map((w, i) => (
                <li key={i} className="leading-relaxed break-words">
                  {w}
                </li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            aria-label="Dismiss warnings"
            onClick={() => setSyncWarnings([])}
            className="text-[#92400E]/70 hover:text-[#92400E] shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Multi-level Scope Controls */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white p-4 flex flex-col gap-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div
            role="tablist"
            aria-label="Analytics selection scope"
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#E6ECF3] self-start overflow-x-auto max-w-full"
          >
            {(
              [
                ['all', 'All Accounts & Pages'],
                ['account', 'Single Account'],
                ['page', 'Single Page'],
              ] as [ScopeMode, string][]
            ).map(([mode, label]) => {
              const active = scope === mode;
              return (
                <button
                  key={mode}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  onClick={() => setScope(mode)}
                  className={`min-h-[34px] px-3.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-[#0B1220] shadow-xs'
                      : 'text-[#526075] hover:text-[#0B1220]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {scope === 'account' && accounts.length > 0 && (
            <div className="flex items-center gap-2 min-w-0">
              <label
                htmlFor="analytics-account-select"
                className="text-xs font-medium text-[#526075] whitespace-nowrap shrink-0"
              >
                Account:
              </label>
              <CustomSelect
                id="analytics-account-select"
                value={effectiveAccountId}
                onChange={(val) => setSelectedAccountId(val)}
                size="sm"
                fullWidth={false}
                className="min-w-[210px] max-w-full"
                menuMinWidth={260}
                searchPlaceholder="Search account..."
                options={accounts.map((acc) => {
                  const dotTone: SelectDotTone =
                    acc.status === 'connected'
                      ? 'green'
                      : acc.status === 'token_expiring'
                      ? 'amber'
                      : 'red';
                  const statusLabel =
                    acc.status === 'connected'
                      ? 'Connected'
                      : acc.status === 'token_expiring'
                      ? 'Expiring'
                      : 'Disconnected';
                  return {
                    value: acc.id,
                    label: acc.name,
                    meta: statusLabel,
                    dotTone,
                  };
                })}
              />
            </div>
          )}

          {scope === 'page' && pages.length > 0 && (
            <div className="flex items-center gap-2 min-w-0">
              <label
                htmlFor="analytics-page-select"
                className="text-xs font-medium text-[#526075] whitespace-nowrap shrink-0"
              >
                Page:
              </label>
              <CustomSelect
                id="analytics-page-select"
                value={effectivePageId}
                onChange={(val) => setSelectedPageId(val)}
                size="sm"
                fullWidth={false}
                className="min-w-[230px] max-w-full"
                menuMinWidth={290}
                searchPlaceholder="Search page..."
                options={pages.map((pg) => {
                  const dotTone: SelectDotTone =
                    pg.status === 'active'
                      ? 'green'
                      : pg.status === 'paused'
                      ? 'amber'
                      : 'red';
                  return {
                    value: pg.id,
                    label: pg.name,
                    description: accountNameById.get(pg.accountId)?.name ?? 'Account',
                    dotTone,
                  };
                })}
              />
            </div>
          )}
        </div>

        {/* Search + Page Status Filter */}
        <div className="pt-3 border-t border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search
              className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter pages by name, tag, or account..."
              aria-label="Filter analytics pages"
              className="w-full min-h-[38px] rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] pl-9 pr-3 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
            />
          </div>

          <div
            role="tablist"
            aria-label="Filter pages by status"
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#EEF3F8] self-start overflow-x-auto max-w-full"
          >
            {(
              [
                ['all', 'All Statuses'],
                ['active', 'Active'],
                ['paused', 'Paused'],
                ['restricted', 'Restricted'],
              ] as [PageStatusFilter, string][]
            ).map(([status, label]) => {
              const active = statusFilter === status;
              return (
                <button
                  key={status}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  onClick={() => setStatusFilter(status)}
                  className={`min-h-[30px] px-2.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-[#0B1220] shadow-xs'
                      : 'text-[#526075] hover:text-[#0B1220]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Tag Filter Row */}
        {allTags.length > 0 && (
          <div className="pt-3 border-t border-[#E2E8F0] flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <Tag className="w-3.5 h-3.5 text-[#64748B] shrink-0 mr-1" aria-hidden="true" />
            <button
              type="button"
              onClick={() => setTagFilter('all')}
              className={`min-h-[28px] px-2.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                effectiveTagFilter === 'all'
                  ? 'bg-[#0B1220] text-white'
                  : 'bg-[#EEF3F8] text-[#526075] hover:text-[#0B1220]'
              }`}
            >
              All tags
            </button>
            {allTags.map((tag) => {
              const active = effectiveTagFilter.toLowerCase() === tag.toLowerCase();
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setTagFilter(active ? 'all' : tag)}
                  className={`min-h-[28px] px-2.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#1D4ED8] text-white'
                      : 'bg-[#EEF3F8] text-[#526075] hover:text-[#0B1220]'
                  }`}
                >
                  {tag}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setTagFilter(effectiveTagFilter === '__untagged__' ? 'all' : '__untagged__')}
              className={`min-h-[28px] px-2.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                effectiveTagFilter === '__untagged__'
                  ? 'bg-[#0B1220] text-white'
                  : 'bg-[#EEF3F8] text-[#526075] hover:text-[#0B1220]'
              }`}
            >
              Untagged
            </button>
          </div>
        )}
      </div>

      {pages.length === 0 ? (
        <div className="rounded-xl border border-[#E2E8F0] bg-white py-16 px-6 text-center flex flex-col items-center">
          <p className="text-sm font-semibold text-[#0B1220]">
            No pages to analyze yet
          </p>
          <p className="mt-1.5 text-xs text-[#64748B] max-w-[38ch] leading-relaxed">
            Link a Facebook account and add one or more pages in the Accounts
            section to see aggregated metrics and page-level status breakdowns here.
          </p>
          <button
            type="button"
            onClick={onOpenAccounts}
            className="mt-5 min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5"
          >
            <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Go to Accounts</span>
          </button>
        </div>
      ) : (
        <>
          {/* Helpful guidance when all synced Meta insight metrics are 0 */}
          {scopedPages.length > 0 && !aggregates.hasAnyInsights && !syncingInsights && (
            <div className="rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] px-4 py-3 text-xs text-[#1E3A8A] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <p className="leading-relaxed">
                28-day views and unique viewers are currently <span className="font-mono font-semibold">0</span>. Meta replaced legacy reach metrics with <span className="font-mono">page_media_view</span> &amp; <span className="font-mono">page_total_media_view_unique</span> — click <strong>Sync Insights</strong> to refresh, and confirm your token has <span className="font-mono">read_insights</span> and <span className="font-mono">pages_read_engagement</span>.
              </p>
              {syncableAccounts.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleSyncInsights()}
                  className="min-h-[34px] px-3 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold whitespace-nowrap shrink-0 self-start sm:self-center"
                >
                  Sync now
                </button>
              )}
            </div>
          )}

          {/* Aggregated KPI strip with clean mobile 2x2 and desktop 4-col borders */}
          <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#E2E8F0] rounded-xl bg-white overflow-hidden">
            {[
              {
                label: 'Total followers',
                value: formatCompact(aggregates.totalFollowers),
                meta: `${aggregates.activeCount} active · ${aggregates.pausedCount} paused · ${aggregates.restrictedCount} restricted`,
              },
              {
                label: '28-day viewers',
                value: formatCompact(aggregates.totalReach),
                meta: `Unique across ${scopedPages.length} page(s)`,
              },
              {
                label: '28-day views',
                value: formatCompact(aggregates.totalViews),
                meta: `${aggregates.totalReels.toLocaleString()} reels on Meta`,
              },
              {
                label: 'Avg engagement',
                value: `${aggregates.avgEngagement.toFixed(1)}%`,
                meta: 'Mean of pages with data',
              },
            ].map((kpi, idx) => (
              <div
                key={kpi.label}
                className={`p-4 sm:p-5 lg:p-6 ${
                  idx % 2 === 1 ? 'border-l border-[#E2E8F0]' : ''
                } ${idx >= 2 ? 'border-t border-[#E2E8F0] lg:border-t-0' : ''} ${
                  idx === 2 ? 'lg:border-l lg:border-[#E2E8F0]' : ''
                }`}
              >
                <p className="text-xs font-medium text-[#526075]">{kpi.label}</p>
                <p className="mt-2 font-mono text-2xl lg:text-[28px] font-medium text-[#0B1220] tabular-nums tracking-tight">
                  {kpi.value}
                </p>
                <p className="mt-1 text-xs text-[#64748B] tabular-nums truncate">
                  {kpi.meta}
                </p>
              </div>
            ))}
          </div>

          {/* F10 Publishing Performance (always 100% real from Firestore logs) */}
          <section className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-semibold text-[#0B1220]">
                  F10 publishing performance
                </h2>
                <p className="text-xs text-[#64748B] mt-0.5">
                  Recent Reel uploads tracked directly inside F10 (up to 30 latest logs)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
                {scopedPosts.some((p) => p.status === 'scheduled' && Boolean(p.videoId)) && (
                  <button
                    type="button"
                    disabled={checkingScheduled}
                    onClick={() => void syncScheduledReelStatuses(reelPosts, true)}
                    className="min-h-[28px] px-2.5 rounded-md border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-[11px] font-medium text-[#0B1220] inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    {checkingScheduled ? (
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="w-3 h-3" aria-hidden="true" />
                    )}
                    <span>Check status</span>
                  </button>
                )}
                {postStats.successRate !== null && (
                  <span className="text-xs font-mono font-semibold text-[#15803D] bg-[#F0FDF4] border border-[#15803D]/20 px-2.5 py-1 rounded-md tabular-nums">
                    {postStats.successRate}% success rate
                  </span>
                )}
              </div>
            </div>

            {loadingPosts ? (
              <div className="px-5 py-8 flex items-center justify-center gap-2 text-xs text-[#64748B]">
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Loading publishing activity...</span>
              </div>
            ) : postStats.total === 0 ? (
              <div className="px-5 py-8 text-center">
                <p className="text-xs font-medium text-[#0B1220]">
                  No Reel posts recorded for this selection yet
                </p>
                <p className="mt-1 text-[11px] text-[#64748B]">
                  Publish Reels from the Post tab to track success rates and recent links here.
                </p>
              </div>
            ) : (
              <div>
                <div className="grid grid-cols-2 sm:grid-cols-4 border-b border-[#E2E8F0] bg-[#FAFBFD]">
                  <div className="px-4 py-3 text-center sm:text-left sm:px-5 border-b sm:border-b-0 border-r border-[#E2E8F0]">
                    <p className="text-[11px] text-[#64748B]">Published</p>
                    <p className="font-mono text-lg font-semibold text-[#15803D] tabular-nums">
                      {postStats.published}
                    </p>
                  </div>
                  <div className="px-4 py-3 text-center sm:text-left sm:px-5 border-b sm:border-b-0 sm:border-r border-[#E2E8F0]">
                    <p className="text-[11px] text-[#64748B]">Scheduled</p>
                    <p className="font-mono text-lg font-semibold text-[#1D4ED8] tabular-nums">
                      {postStats.scheduled}
                    </p>
                  </div>
                  <div className="px-4 py-3 text-center sm:text-left sm:px-5 border-r border-[#E2E8F0]">
                    <p className="text-[11px] text-[#64748B]">Drafts</p>
                    <p className="font-mono text-lg font-semibold text-[#B45309] tabular-nums">
                      {postStats.draft}
                    </p>
                  </div>
                  <div className="px-4 py-3 text-center sm:text-left sm:px-5">
                    <p className="text-[11px] text-[#64748B]">Failed</p>
                    <p className="font-mono text-lg font-semibold text-[#B91C1C] tabular-nums">
                      {postStats.failed}
                    </p>
                  </div>
                </div>

                <ul className="divide-y divide-[#E2E8F0]">
                  {scopedPosts.slice(0, 6).map((post) => {
                    const matchedPage = pageById.get(post.pageDocId);
                    const timeLabel =
                      post.status === 'scheduled' && post.scheduledPublishTime
                        ? `Scheduled: ${formatUnixTime(post.scheduledPublishTime)}`
                        : post.status === 'published' && post.scheduledPublishTime
                        ? `Published: ${formatUnixTime(post.scheduledPublishTime)}`
                        : formatRelativeTime(post.createdAt);
                    return (
                      <li
                        key={post.id}
                        className="px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-xs hover:bg-[#F7F9FC]/60"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <PageAvatar
                            name={post.pageName || matchedPage?.name || 'Page'}
                            pictureUrl={matchedPage?.pictureUrl}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <p className="font-semibold text-[#0B1220] truncate">
                              {post.pageName || matchedPage?.name || 'Facebook Page'}
                            </p>
                            <p className="text-[11px] text-[#64748B] truncate">
                              {post.caption || post.fileName || 'Reel upload'}
                            </p>
                            <p
                              className={`sm:hidden text-[10px] font-mono tabular-nums mt-0.5 ${
                                post.status === 'scheduled' && post.scheduledPublishTime
                                  ? 'text-[#1D4ED8] font-medium'
                                  : 'text-[#64748B]'
                              }`}
                            >
                              {timeLabel}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          <span
                            className={`hidden sm:inline font-mono text-[11px] tabular-nums ${
                              post.status === 'scheduled' && post.scheduledPublishTime
                                ? 'text-[#1D4ED8] font-medium'
                                : 'text-[#64748B]'
                            }`}
                          >
                            {timeLabel}
                          </span>
                          {post.status === 'published' ? (
                            <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Published</span>
                            </span>
                          ) : post.status === 'scheduled' ? (
                            <span className="inline-flex items-center gap-1 font-medium text-[#1D4ED8]">
                              <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Scheduled</span>
                            </span>
                          ) : post.status === 'draft' ? (
                            <span className="inline-flex items-center gap-1 font-medium text-[#B45309]">
                              <PauseCircle className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Draft</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 font-medium text-[#B91C1C]">
                              <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Failed</span>
                            </span>
                          )}
                          {post.permalinkUrl && (
                            <a
                              href={post.permalinkUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open Reel on ${post.pageName}`}
                              className="inline-flex items-center gap-1 text-[#1D4ED8] font-medium hover:underline"
                            >
                              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </section>

          {/* Real comparison chart across selected pages */}
          {chartData.items.length > 0 && (
            <section className="rounded-xl border border-[#E2E8F0] bg-white p-5 sm:p-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#0B1220]">
                    Page comparison
                  </h2>
                  <p className="text-xs text-[#64748B] mt-0.5">
                    Top {chartData.items.length} page(s) in current selection
                  </p>
                </div>
                <div
                  role="group"
                  aria-label="Chart metric"
                  className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#EEF3F8] self-start overflow-x-auto max-w-full"
                >
                  {(
                    [
                      ['views30d', 'Views'],
                      ['reach30d', 'Viewers'],
                      ['followers', 'Followers'],
                      ['engagementRate', 'Eng. %'],
                    ] as [ChartMetric, string][]
                  ).map(([metric, label]) => {
                    const active = chartMetric === metric;
                    return (
                      <button
                        key={metric}
                        type="button"
                        onClick={() => setChartMetric(metric)}
                        className={`min-h-[30px] px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-white text-[#0B1220] shadow-xs'
                            : 'text-[#526075] hover:text-[#0B1220]'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-3.5">
                {chartData.items.map((pg) => {
                  const val = pg[chartMetric];
                  const pct = val > 0 ? Math.max(2, Math.round((val / chartData.maxVal) * 100)) : 0;
                  const barColor =
                    pg.status === 'active'
                      ? 'bg-[#1D4ED8]'
                      : pg.status === 'paused'
                      ? 'bg-[#D97706]'
                      : 'bg-[#DC2626]';
                  return (
                    <div key={pg.id} className="grid grid-cols-12 items-center gap-3">
                      <div className="col-span-5 sm:col-span-4 min-w-0 flex items-center gap-2">
                        <PageAvatar name={pg.name} pictureUrl={pg.pictureUrl} size="sm" />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[#0B1220] truncate">
                            {pg.name}
                          </p>
                          <p className="text-[11px] text-[#64748B] truncate">
                            {accountNameById.get(pg.accountId)?.name ?? 'Account'}
                          </p>
                        </div>
                      </div>
                      <div className="col-span-5 sm:col-span-6">
                        <div className="h-2.5 w-full rounded-full bg-[#EEF3F8] overflow-hidden">
                          {pct > 0 && (
                            <div
                              className={`h-full w-full origin-left rounded-full transition-transform duration-300 ${barColor}`}
                              style={{ transform: `scaleX(${pct / 100})` }}
                            />
                          )}
                        </div>
                      </div>
                      <div className="col-span-2 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                        {chartMetric === 'engagementRate'
                          ? `${val.toFixed(1)}%`
                          : formatCompact(val)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Detailed Sortable Pages Table */}
          <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
            {scopedPages.length === 0 ? (
              <div className="py-12 px-6 text-center">
                <p className="text-sm font-medium text-[#0B1220]">
                  No pages match these filters
                </p>
                <p className="mt-1 text-xs text-[#64748B]">
                  Adjust your account scope, status filter, tag filter, or search text.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E2E8F0] bg-[#F7F9FC] text-xs font-medium text-[#526075]">
                      <th className="py-3 px-5">
                        <button
                          type="button"
                          onClick={() => handleSort('name')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220]"
                        >
                          <span>Page</span>
                          <SortIcon column="name" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4">Account</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('followers')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220] ml-auto"
                        >
                          <span>Followers</span>
                          <SortIcon column="followers" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('reach30d')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220] ml-auto"
                        >
                          <span>28d Viewers</span>
                          <SortIcon column="reach30d" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('views30d')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220] ml-auto"
                        >
                          <span>28d Views</span>
                          <SortIcon column="views30d" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('engagementRate')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220] ml-auto"
                        >
                          <span>Eng.</span>
                          <SortIcon column="engagementRate" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('reelsCount')}
                          className="inline-flex items-center gap-1 hover:text-[#0B1220] ml-auto"
                        >
                          <span>Reels</span>
                          <SortIcon column="reelsCount" activeKey={sortKey} dir={sortDir} />
                        </button>
                      </th>
                      <th className="py-3 px-4 text-right">Synced</th>
                      <th className="py-3 px-5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0] text-sm">
                    {scopedPages.map((pg) => {
                      const parentAcc = accountNameById.get(pg.accountId);
                      return (
                        <tr
                          key={pg.id}
                          className="hover:bg-[#F7F9FC]/70 transition-colors"
                        >
                          <td className="py-3 px-5 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setInspectingPage(pg)}
                              className="flex items-center gap-2.5 text-left group"
                            >
                              <PageAvatar name={pg.name} pictureUrl={pg.pictureUrl} size="sm" />
                              <div className="min-w-0">
                                <p className="font-semibold text-[#0B1220] group-hover:text-[#1D4ED8] transition-colors">
                                  {pg.name}
                                </p>
                                <p className="text-xs text-[#64748B]">
                                  {pg.handle ? `${pg.handle} · ` : ''}
                                  {pg.category}
                                </p>
                              </div>
                            </button>
                          </td>
                          <td className="py-3 px-4 text-xs text-[#526075] whitespace-nowrap">
                            {parentAcc?.name ?? '—'}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <StatusBadgeText status={pg.status} />
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                            {pg.followers.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                            {pg.reach30d.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                            {pg.views30d.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                            {pg.engagementRate.toFixed(1)}%
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#0B1220] tabular-nums whitespace-nowrap">
                            {pg.reelsCount.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs text-[#64748B] tabular-nums whitespace-nowrap">
                            {formatSynced(pg.lastSyncedAt)}
                          </td>
                          <td className="py-3 px-5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setInspectingPage(pg)}
                                className="min-h-[32px] px-2.5 inline-flex items-center gap-1.5 rounded-md border border-[#1D4ED8]/30 bg-[#EFF6FF] hover:bg-[#DBEAFE]/70 text-xs font-medium text-[#1D4ED8] transition-colors"
                              >
                                <Film className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Posts</span>
                              </button>
                              <button
                                type="button"
                                aria-label={`Edit metrics for ${pg.name}`}
                                onClick={() => openEditModal(pg)}
                                className="w-8 h-8 inline-flex items-center justify-center rounded-md border border-[#E2E8F0] hover:bg-[#EEF3F8] text-[#526075] hover:text-[#0B1220]"
                              >
                                <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Inline individual Page posts, views & restrictions panel in Single Page mode */}
          {scope === 'page' && effectivePageId && (() => {
            const activePg = pageById.get(effectivePageId);
            if (!activePg) return null;
            const acc = accountNameById.get(activePg.accountId);
            const fbUserId = acc?.fbUserId ?? '';
            const hasToken = Boolean(
              fbUserId && (readyTokenHints.has(fbUserId) || sealedTokens.has(fbUserId))
            );
            return (
              <PagePostsPanel
                page={activePg}
                account={acc}
                sealedToken={fbUserId ? sealedTokens.get(fbUserId) : undefined}
                hasStoredToken={hasToken}
                onOpenAccounts={onOpenAccounts}
                mode="inline"
              />
            );
          })()}
        </>
      )}

      {/* Per-Page Posts, Views & Restrictions Modal */}
      {inspectingPage && (() => {
        const acc = accountNameById.get(inspectingPage.accountId);
        const fbUserId = acc?.fbUserId ?? '';
        const hasToken = Boolean(
          fbUserId && (readyTokenHints.has(fbUserId) || sealedTokens.has(fbUserId))
        );
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${inspectingPage.name} posts and restrictions`}
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5"
          >
            <button
              type="button"
              aria-label="Close posts viewer"
              onClick={() => setInspectingPage(null)}
              className="fixed inset-0 bg-[#0B1220]/40 backdrop-blur-[2px]"
            />
            <div className="relative z-10 w-full max-w-[920px] anim-card-enter">
              <PagePostsPanel
                page={inspectingPage}
                account={acc}
                sealedToken={fbUserId ? sealedTokens.get(fbUserId) : undefined}
                hasStoredToken={hasToken}
                onOpenAccounts={() => {
                  setInspectingPage(null);
                  onOpenAccounts();
                }}
                mode="modal"
                onClose={() => setInspectingPage(null)}
              />
            </div>
          </div>
        );
      })()}

      {/* Edit Page Stats & Status Modal */}
      {editingPage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-page-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <button
            type="button"
            aria-label="Close modal"
            onClick={() => !savingEdit && setEditingPage(null)}
            className="fixed inset-0 bg-[#0B1220]/35 backdrop-blur-[2px]"
          />
          <div className="relative z-10 w-full max-w-[440px] rounded-2xl border border-[#E2E8F0] bg-white p-6 sm:p-7 anim-card-enter">
            <div className="flex items-start justify-between gap-4 mb-5">
              <div>
                <h2
                  id="edit-page-title"
                  className="font-display text-lg font-bold text-[#0B1220]"
                >
                  Update {editingPage.name}
                </h2>
                <p className="mt-0.5 text-xs text-[#526075]">
                  Adjust page status and current metrics.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                disabled={savingEdit}
                onClick={() => setEditingPage(null)}
                className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-[#64748B] hover:bg-[#EEF3F8]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="space-y-4">
              {editError && (
                <div
                  role="alert"
                  className="rounded-lg border border-[#B91C1C]/20 bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]"
                >
                  {editError}
                </div>
              )}

              <div>
                <label
                  htmlFor="edit-pg-status"
                  className="block text-xs font-medium text-[#0B1220] mb-1.5"
                >
                  Page status
                </label>
                <CustomSelect<FbPageStatus>
                  id="edit-pg-status"
                  value={editStatus}
                  onChange={(val) => setEditStatus(val)}
                  options={[
                    {
                      value: 'active',
                      label: 'Active',
                      description: 'Page is healthy and publishing normally',
                      dotTone: 'green',
                    },
                    {
                      value: 'paused',
                      label: 'Paused',
                      description: 'Temporarily excluded from uploads',
                      dotTone: 'amber',
                    },
                    {
                      value: 'restricted',
                      label: 'Restricted',
                      description: 'Flagged or limited by Facebook',
                      dotTone: 'red',
                    },
                  ]}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ep-fol" className="block text-[11px] text-[#526075] mb-1">
                    Followers
                  </label>
                  <input
                    id="ep-fol"
                    type="number"
                    min="0"
                    value={editFollowers}
                    onChange={(e) => setEditFollowers(e.target.value)}
                    className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="ep-reach" className="block text-[11px] text-[#526075] mb-1">
                    28d Viewers
                  </label>
                  <input
                    id="ep-reach"
                    type="number"
                    min="0"
                    value={editReach}
                    onChange={(e) => setEditReach(e.target.value)}
                    className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="ep-views" className="block text-[11px] text-[#526075] mb-1">
                    28d Views
                  </label>
                  <input
                    id="ep-views"
                    type="number"
                    min="0"
                    value={editViews}
                    onChange={(e) => setEditViews(e.target.value)}
                    className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="ep-eng" className="block text-[11px] text-[#526075] mb-1">
                    Engagement %
                  </label>
                  <input
                    id="ep-eng"
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    value={editEngagement}
                    onChange={(e) => setEditEngagement(e.target.value)}
                    className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="ep-reels" className="block text-[11px] text-[#526075] mb-1">
                    Reels count
                  </label>
                  <input
                    id="ep-reels"
                    type="number"
                    min="0"
                    value={editReels}
                    onChange={(e) => setEditReels(e.target.value)}
                    className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={savingEdit}
                  onClick={() => setEditingPage(null)}
                  className="min-h-[40px] px-4 rounded-lg border border-[#E2E8F0] text-sm font-medium text-[#526075] hover:bg-[#F7F9FC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="min-h-[40px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-sm font-semibold text-white inline-flex items-center gap-2 disabled:opacity-60"
                >
                  {savingEdit ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>Save Changes</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
