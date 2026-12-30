import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Film,
  Heart,
  Loader2,
  MessageCircle,
  RefreshCw,
  Search,
  Share2,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { PageAvatar } from '../ui/PageAvatar';
import { CustomSelect } from '../ui/CustomSelect';
import {
  clearMetaPagePostsCache,
  fetchMetaPagePosts,
  type FbAccount,
  type FbPage,
  type MetaPagePostItem,
  type MetaPagePostRestrictionStatus,
  type MetaPagePostsFilter,
} from '../../workspaceApi';

type ViewFilterTab = 'all' | 'reels' | 'posts' | 'flagged';
type PostSortOption = 'newest' | 'views_desc' | 'views_asc' | 'likes_desc';

interface PagePostsPanelProps {
  page: FbPage;
  account: FbAccount | undefined;
  sealedToken?: string;
  hasStoredToken: boolean;
  onOpenAccounts: () => void;
  /** Render inside a modal/drawer (shows close button and tighter header) */
  mode?: 'inline' | 'modal';
  onClose?: () => void;
}

function formatCompact(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toLocaleString();
}

function formatDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatDuration(sec?: number): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function RestrictionStatusBadge({ status }: { status: MetaPagePostRestrictionStatus }) {
  if (status === 'none') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#15803D] bg-[#F0FDF4] border border-[#15803D]/20 px-2 py-0.5 rounded-md whitespace-nowrap">
        <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>No restrictions</span>
      </span>
    );
  }
  if (status === 'copyright') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B91C1C] bg-[#FEF2F2] border border-[#B91C1C]/25 px-2 py-0.5 rounded-md whitespace-nowrap">
        <ShieldAlert className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Copyright</span>
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B91C1C] bg-[#FEF2F2] border border-[#B91C1C]/25 px-2 py-0.5 rounded-md whitespace-nowrap">
        <XCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Error</span>
      </span>
    );
  }
  if (status === 'restricted') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B91C1C] bg-[#FEF2F2] border border-[#B91C1C]/25 px-2 py-0.5 rounded-md whitespace-nowrap">
        <ShieldAlert className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Restricted</span>
      </span>
    );
  }
  if (status === 'hidden') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#92400E] bg-[#FFFBEB] border border-[#F59E0B]/30 px-2 py-0.5 rounded-md whitespace-nowrap">
        <EyeOff className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Hidden</span>
      </span>
    );
  }
  if (status === 'draft') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#92400E] bg-[#FFFBEB] border border-[#F59E0B]/30 px-2 py-0.5 rounded-md whitespace-nowrap">
        <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>Draft</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1D4ED8] bg-[#EFF6FF] border border-[#1D4ED8]/20 px-2 py-0.5 rounded-md whitespace-nowrap">
      <Loader2 className="w-3 h-3 animate-spin shrink-0" aria-hidden="true" />
      <span>Processing</span>
    </span>
  );
}

export function PagePostsPanel({
  page,
  account,
  sealedToken,
  hasStoredToken,
  onOpenAccounts,
  mode = 'inline',
  onClose,
}: PagePostsPanelProps) {
  const [items, setItems] = useState<MetaPagePostItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [nextReelsCursor, setNextReelsCursor] = useState<string | null>(null);
  const [nextPostsCursor, setNextPostsCursor] = useState<string | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set());

  const [tab, setTab] = useState<ViewFilterTab>('all');
  const [sortBy, setSortBy] = useState<PostSortOption>('newest');
  const [searchQuery, setSearchQuery] = useState('');

  const fbUserId = account?.fbUserId ?? '';
  const fbPageId = page.fbPageId ?? '';

  const apiFilter: MetaPagePostsFilter =
    tab === 'reels' ? 'reels' : tab === 'posts' ? 'posts' : 'all';

  const loadPosts = useCallback(
    async (opts?: { forceRefresh?: boolean; append?: boolean; overrideFilter?: MetaPagePostsFilter }) => {
      if (!fbPageId || !fbUserId || !hasStoredToken) return;
      const append = opts?.append === true;
      const targetFilter = opts?.overrideFilter ?? apiFilter;

      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError('');
      }

      try {
        const res = await fetchMetaPagePosts({
          fbUserId,
          fbPageId,
          sealedToken,
          filter: targetFilter,
          limit: 25,
          reelsCursor: append ? nextReelsCursor : null,
          postsCursor: append ? nextPostsCursor : null,
          reelsDone: append ? nextReelsCursor === null : false,
          postsDone: append ? nextPostsCursor === null : false,
          forceRefresh: opts?.forceRefresh,
        });

        setWarnings(res.warnings ?? []);
        setNextReelsCursor(res.nextReelsCursor ?? null);
        setNextPostsCursor(res.nextPostsCursor ?? null);
        setHasLoadedOnce(true);

        if (append) {
          setItems((prev) => {
            const seen = new Set(prev.map((p) => p.id));
            const merged = [...prev];
            for (const incoming of res.items) {
              if (!seen.has(incoming.id)) {
                seen.add(incoming.id);
                merged.push(incoming);
              }
            }
            return merged;
          });
        } else {
          setItems(res.items);
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load posts for this Page right now.'
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [fbPageId, fbUserId, hasStoredToken, sealedToken, apiFilter, nextReelsCursor, nextPostsCursor]
  );

  // Reset & fetch when the selected page changes
  useEffect(() => {
    setItems([]);
    setWarnings([]);
    setError('');
    setNextReelsCursor(null);
    setNextPostsCursor(null);
    setHasLoadedOnce(false);
    setBrokenThumbs(new Set());
    setTab('all');
    setSearchQuery('');
    if (fbPageId && fbUserId && hasStoredToken) {
      void loadPosts({ overrideFilter: 'all' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id, fbPageId, fbUserId, hasStoredToken]);

  const handleRefresh = () => {
    clearMetaPagePostsCache(fbPageId);
    setNextReelsCursor(null);
    setNextPostsCursor(null);
    void loadPosts({ forceRefresh: true, overrideFilter: 'all' });
  };

  const summary = useMemo(() => {
    let totalViews = 0;
    let viewsKnownCount = 0;
    let reelsCount = 0;
    let postsCount = 0;
    let flaggedCount = 0;
    let hiddenOrDraftCount = 0;

    for (const item of items) {
      if (item.type === 'reel') reelsCount += 1;
      else postsCount += 1;
      if (item.views !== null) {
        totalViews += item.views;
        viewsKnownCount += 1;
      }
      if (item.restrictionStatus !== 'none') {
        flaggedCount += 1;
        if (item.restrictionStatus === 'hidden' || item.restrictionStatus === 'draft') {
          hiddenOrDraftCount += 1;
        }
      }
    }

    return {
      total: items.length,
      reelsCount,
      postsCount,
      totalViews,
      viewsKnownCount,
      flaggedCount,
      hiddenOrDraftCount,
    };
  }, [items]);

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = items.filter((item) => {
      if (tab === 'reels' && item.type !== 'reel') return false;
      if (tab === 'posts' && item.type === 'reel') return false;
      if (tab === 'flagged' && item.restrictionStatus === 'none') return false;
      if (q) {
        const hay = `${item.caption} ${item.restrictions.join(' ')} ${item.type}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (sortBy === 'views_desc') return (b.views ?? -1) - (a.views ?? -1);
      if (sortBy === 'views_asc') return (a.views ?? Number.MAX_SAFE_INTEGER) - (b.views ?? Number.MAX_SAFE_INTEGER);
      if (sortBy === 'likes_desc') return (b.likes ?? -1) - (a.likes ?? -1);
      const ta = a.createdTime ? Date.parse(a.createdTime) : 0;
      const tb = b.createdTime ? Date.parse(b.createdTime) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });

    return list;
  }, [items, tab, searchQuery, sortBy]);

  const canLoadMore = Boolean(nextReelsCursor || nextPostsCursor);

  return (
    <section
      className={
        mode === 'modal'
          ? 'flex flex-col max-h-[88vh] bg-white rounded-2xl border border-[#E2E8F0] overflow-hidden w-full max-w-[920px]'
          : 'rounded-xl border border-[#E2E8F0] bg-white overflow-hidden'
      }
    >
      {/* Header */}
      <div className="px-4 sm:px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3 shrink-0 bg-white">
        <div className="flex items-center gap-3 min-w-0">
          <PageAvatar name={page.name} pictureUrl={page.pictureUrl} size="md" />
          <div className="min-w-0">
            <h2 className="font-display text-base font-bold text-[#0B1220] truncate">
              {page.name} — Posts &amp; Restrictions
            </h2>
            <p className="text-xs text-[#64748B] truncate">
              {account?.name ?? 'Facebook Account'} · Live Reels, feed posts, views &amp; Meta status flags
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {fbPageId && hasStoredToken && (
            <button
              type="button"
              disabled={loading || loadingMore}
              onClick={handleRefresh}
              className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#526075] hover:text-[#0B1220] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          )}
          {mode === 'modal' && onClose && (
            <button
              type="button"
              aria-label="Close posts viewer"
              onClick={onClose}
              className="w-9 h-9 inline-flex items-center justify-center rounded-lg text-[#64748B] hover:bg-[#EEF3F8] hover:text-[#0B1220]"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className={mode === 'modal' ? 'overflow-y-auto flex-1' : ''}>
        {!fbPageId || !fbUserId || !hasStoredToken ? (
          <div className="px-6 py-12 text-center flex flex-col items-center">
            <ShieldAlert className="w-8 h-8 text-[#94A3B8] mb-3" aria-hidden="true" />
            <p className="text-sm font-semibold text-[#0B1220]">
              Stored Meta token required
            </p>
            <p className="mt-1 text-xs text-[#64748B] max-w-[42ch] leading-relaxed">
              {!fbPageId
                ? 'This Page was added manually and is not linked to a live Facebook Page.'
                : 'Reconnect this Facebook account in the Accounts tab so F10 can read its posts, views, and restriction flags.'}
            </p>
            <button
              type="button"
              onClick={onOpenAccounts}
              className="mt-4 min-h-[38px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white"
            >
              Go to Accounts
            </button>
          </div>
        ) : (
          <>
            {/* Summary strip */}
            {hasLoadedOnce && items.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-4 border-b border-[#E2E8F0] bg-[#FAFBFD]">
                {[
                  {
                    label: 'Loaded posts',
                    value: summary.total.toLocaleString(),
                    meta: `${summary.reelsCount} reels · ${summary.postsCount} posts`,
                    tone: 'text-[#0B1220]',
                  },
                  {
                    label: 'Total views',
                    value:
                      summary.viewsKnownCount > 0
                        ? formatCompact(summary.totalViews)
                        : '—',
                    meta: `${summary.viewsKnownCount}/${summary.total} with view data`,
                    tone: 'text-[#0B1220]',
                  },
                  {
                    label: 'Flagged / Restricted',
                    value: summary.flaggedCount.toLocaleString(),
                    meta:
                      summary.flaggedCount === 0
                        ? 'All loaded posts clear'
                        : 'Needs attention',
                    tone: summary.flaggedCount > 0 ? 'text-[#B91C1C]' : 'text-[#15803D]',
                  },
                  {
                    label: 'Hidden / Draft',
                    value: summary.hiddenOrDraftCount.toLocaleString(),
                    meta: 'Not publicly visible',
                    tone: summary.hiddenOrDraftCount > 0 ? 'text-[#B45309]' : 'text-[#526075]',
                  },
                ].map((stat, idx) => (
                  <div
                    key={stat.label}
                    className={`px-4 py-3 ${
                      idx % 2 === 1 ? 'border-l border-[#E2E8F0]' : ''
                    } ${idx >= 2 ? 'border-t border-[#E2E8F0] sm:border-t-0' : ''} ${
                      idx === 2 ? 'sm:border-l sm:border-[#E2E8F0]' : ''
                    }`}
                  >
                    <p className="text-[11px] font-medium text-[#64748B]">{stat.label}</p>
                    <p className={`mt-0.5 font-mono text-lg font-semibold tabular-nums ${stat.tone}`}>
                      {stat.value}
                    </p>
                    <p className="text-[11px] text-[#64748B] truncate">{stat.meta}</p>
                  </div>
                ))}
              </div>
            )}

            {/* Warnings & Error */}
            {error && (
              <div
                role="alert"
                className="mx-4 sm:mx-5 mt-4 rounded-lg border border-[#B91C1C]/20 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#B91C1C] flex items-start gap-2"
              >
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="leading-relaxed">{error}</span>
              </div>
            )}

            {warnings.length > 0 && (
              <div
                role="status"
                className="mx-4 sm:mx-5 mt-4 rounded-lg border border-[#F59E0B]/30 bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E] flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" aria-hidden="true" />
                <ul className="space-y-0.5 min-w-0">
                  {warnings.map((w, i) => (
                    <li key={i} className="leading-relaxed break-words">
                      {w}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Filter & Sort Controls */}
            {items.length > 0 && (
              <div className="px-4 sm:px-5 py-3 border-b border-[#E2E8F0] flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div
                    role="tablist"
                    aria-label="Filter Page posts"
                    className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#EEF3F8] overflow-x-auto max-w-full"
                  >
                    {(
                      [
                        ['all', `All (${summary.total})`],
                        ['reels', `Reels (${summary.reelsCount})`],
                        ['posts', `Posts (${summary.postsCount})`],
                        ['flagged', `Restricted (${summary.flaggedCount})`],
                      ] as [ViewFilterTab, string][]
                    ).map(([id, label]) => {
                      const active = tab === id;
                      return (
                        <button
                          key={id}
                          role="tab"
                          aria-selected={active}
                          type="button"
                          onClick={() => setTab(id)}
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

                  <CustomSelect<PostSortOption>
                    value={sortBy}
                    onChange={(val) => setSortBy(val)}
                    size="sm"
                    fullWidth={false}
                    className="min-w-[155px]"
                    menuMinWidth={180}
                    options={[
                      { value: 'newest', label: 'Newest first' },
                      { value: 'views_desc', label: 'Most views' },
                      { value: 'views_asc', label: 'Least views' },
                      { value: 'likes_desc', label: 'Most likes' },
                    ]}
                  />
                </div>

                <div className="relative max-w-sm">
                  <Search
                    className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search caption or restriction..."
                    aria-label="Search Page posts"
                    className="w-full min-h-[36px] rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] pl-8 pr-3 text-xs text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
              </div>
            )}

            {/* Loading state */}
            {loading ? (
              <div className="px-6 py-14 flex flex-col items-center justify-center gap-2.5 text-xs text-[#64748B]">
                <Loader2 className="w-5 h-5 animate-spin text-[#1D4ED8]" aria-hidden="true" />
                <span>Fetching Reels, posts, views &amp; restrictions from Facebook...</span>
              </div>
            ) : visibleItems.length === 0 && !error ? (
              <div className="px-6 py-12 text-center">
                <p className="text-sm font-medium text-[#0B1220]">
                  {items.length === 0
                    ? 'No posts or Reels found on this Page'
                    : 'No posts match your filter'}
                </p>
                <p className="mt-1 text-xs text-[#64748B]">
                  {items.length === 0
                    ? 'Publish Reels or posts to this Page to inspect their views and restrictions here.'
                    : 'Try switching tabs or clearing your search text.'}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-[#E2E8F0]">
                {visibleItems.map((item) => {
                  const thumbOk = item.thumbnailUrl && !brokenThumbs.has(item.id);
                  const dur = formatDuration(item.durationSec);
                  return (
                    <li
                      key={item.id}
                      className="px-4 sm:px-5 py-3.5 hover:bg-[#F7F9FC]/60 transition-colors"
                    >
                      <div className="flex items-start gap-3">
                        {/* Thumbnail */}
                        <div className="relative w-[64px] h-[80px] sm:w-[70px] sm:h-[88px] rounded-lg bg-[#0B1220]/5 border border-[#E2E8F0] overflow-hidden shrink-0 flex items-center justify-center">
                          {thumbOk ? (
                            <img
                              src={item.thumbnailUrl}
                              alt=""
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              onError={() =>
                                setBrokenThumbs((prev) => {
                                  const next = new Set(prev);
                                  next.add(item.id);
                                  return next;
                                })
                              }
                              className="w-full h-full object-cover"
                            />
                          ) : item.type === 'reel' || item.type === 'video' ? (
                            <Film className="w-5 h-5 text-[#94A3B8]" aria-hidden="true" />
                          ) : (
                            <FileText className="w-5 h-5 text-[#94A3B8]" aria-hidden="true" />
                          )}
                          <span className="absolute bottom-1 left-1 text-[9px] font-semibold uppercase tracking-wide text-white bg-[#0B1220]/70 px-1 py-0.5 rounded">
                            {item.type === 'reel' ? 'Reel' : item.type === 'video' ? 'Video' : 'Post'}
                          </span>
                          {dur && (
                            <span className="absolute bottom-1 right-1 text-[9px] font-mono text-white bg-[#0B1220]/70 px-1 py-0.5 rounded">
                              {dur}
                            </span>
                          )}
                        </div>

                        {/* Details */}
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <p className="text-[13px] font-medium text-[#0B1220] line-clamp-2 min-w-0 flex-1 leading-snug">
                              {item.caption || (item.type === 'reel' ? 'Untitled Reel' : 'Facebook Post')}
                            </p>
                            <RestrictionStatusBadge status={item.restrictionStatus} />
                          </div>

                          {/* Restriction details */}
                          {item.restrictions.length > 0 && (
                            <div
                              className={`rounded-md px-2.5 py-1.5 text-[11px] leading-snug ${
                                item.restrictionStatus === 'hidden' ||
                                item.restrictionStatus === 'draft'
                                  ? 'bg-[#FFFBEB] text-[#92400E] border border-[#F59E0B]/25'
                                  : item.restrictionStatus === 'processing'
                                  ? 'bg-[#EFF6FF] text-[#1E3A8A] border border-[#1D4ED8]/20'
                                  : 'bg-[#FEF2F2] text-[#B91C1C] border border-[#B91C1C]/20'
                              }`}
                            >
                              {item.restrictions.join(' · ')}
                            </div>
                          )}

                          {/* Metrics + Date + Link */}
                          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 pt-0.5 text-[11px]">
                            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[#526075]">
                              <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#0B1220] tabular-nums">
                                <Eye className="w-3.5 h-3.5 text-[#1D4ED8]" aria-hidden="true" />
                                <span>
                                  {item.views !== null ? formatCompact(item.views) : '—'}
                                </span>
                                <span className="font-sans font-normal text-[#64748B]">
                                  {item.viewsLabel ?? 'views'}
                                </span>
                              </span>

                              {item.likes !== null && (
                                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                                  <Heart className="w-3 h-3 text-[#64748B]" aria-hidden="true" />
                                  <span>{formatCompact(item.likes)}</span>
                                </span>
                              )}

                              {item.comments !== null && (
                                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                                  <MessageCircle className="w-3 h-3 text-[#64748B]" aria-hidden="true" />
                                  <span>{formatCompact(item.comments)}</span>
                                </span>
                              )}

                              {item.shares !== null && (
                                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                                  <Share2 className="w-3 h-3 text-[#64748B]" aria-hidden="true" />
                                  <span>{formatCompact(item.shares)}</span>
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-3">
                              <span className="font-mono text-[#64748B] tabular-nums">
                                {formatDate(item.createdTime)}
                              </span>
                              {item.permalinkUrl && (
                                <a
                                  href={item.permalinkUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 font-semibold text-[#1D4ED8] hover:underline whitespace-nowrap"
                                >
                                  <span>Open</span>
                                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                                </a>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Pagination + Honest Meta Note */}
            <div className="px-4 sm:px-5 py-3.5 border-t border-[#E2E8F0] bg-[#FAFBFD] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                Flags reflect real Meta Graph API status (copyright matches, hidden, draft, expired, or processing errors). Account-level monetization warnings are only shown inside Meta Business Suite.
              </p>

              {canLoadMore && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void loadPosts({ append: true })}
                  className="min-h-[36px] px-4 rounded-lg border border-[#1D4ED8]/30 bg-white hover:bg-[#EFF6FF] text-xs font-semibold text-[#1D4ED8] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      <span>Loading more...</span>
                    </>
                  ) : (
                    <span>Load more posts</span>
                  )}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
