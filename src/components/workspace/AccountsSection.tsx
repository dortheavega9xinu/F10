import { useState, useMemo, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unlink,
  X,
  XCircle,
} from 'lucide-react';
import { CustomSelect } from '../ui/CustomSelect';
import { PageAvatar } from '../ui/PageAvatar';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import {
  addFbPage,
  callMetaSyncApi,
  deleteSealedToken,
  forgetMetaAccountToken,
  MetaTokenError,
  removeFbPage,
  saveSyncedMetaAccount,
  syncSavedMetaAccount,
  unlinkFbAccountCascade,
  updateFbAccountStatus,
  type FbAccount,
  type FbAccountStatus,
  type FbPage,
  type FbPageStatus,
} from '../../workspaceApi';

interface AccountsSectionProps {
  userId: string;
  accounts: FbAccount[];
  pages: FbPage[];
  sealedTokens: Map<string, string>;
  readyTokenHints: Map<string, string>;
  onReload: (toast?: string) => Promise<void>;
}

type StatusFilter = 'all' | FbAccountStatus;

function formatTimestamp(ts: { toDate: () => Date } | null | undefined): string {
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

function AccountStatusText({ status }: { status: FbAccountStatus }) {
  if (status === 'connected') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#15803D]">
        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Connected</span>
      </span>
    );
  }
  if (status === 'token_expiring') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#B45309]">
        <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Token expiring</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#B91C1C]">
      <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
      <span>Disconnected</span>
    </span>
  );
}

function PageStatusText({ status }: { status: FbPageStatus }) {
  if (status === 'active') {
    return <span className="text-xs font-medium text-[#15803D]">Active</span>;
  }
  if (status === 'paused') {
    return <span className="text-xs font-medium text-[#B45309]">Paused</span>;
  }
  return <span className="text-xs font-medium text-[#B91C1C]">Restricted</span>;
}

export function AccountsSection({
  userId,
  accounts,
  pages,
  sealedTokens,
  readyTokenHints,
  onReload,
}: AccountsSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [busyPageId, setBusyPageId] = useState<string | null>(null);

  // Connect / Sync via Access Token Modal
  const [tokenModalOpen, setTokenModalOpen] = useState(false);
  const [tokenTargetAccount, setTokenTargetAccount] = useState<FbAccount | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenLabel, setTokenLabel] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [tokenLoading, setTokenLoading] = useState(false);
  const [tokenError, setTokenError] = useState('');
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);

  // Unlink / Remove Confirmation Modals
  const [unlinkTarget, setUnlinkTarget] = useState<FbAccount | null>(null);
  const [unlinkLoading, setUnlinkLoading] = useState(false);
  const [removePageTarget, setRemovePageTarget] = useState<FbPage | null>(null);

  // Manual Add Page Modal (optional fallback)
  const [pageModalAccount, setPageModalAccount] = useState<FbAccount | null>(null);
  const [pgName, setPgName] = useState('');
  const [pgHandle, setPgHandle] = useState('');
  const [pgId, setPgId] = useState('');
  const [pgCategory, setPgCategory] = useState('Media');
  const [pgStatus, setPgStatus] = useState<FbPageStatus>('active');
  const [pgFollowers, setPgFollowers] = useState('0');
  const [pgReach, setPgReach] = useState('0');
  const [pgViews, setPgViews] = useState('0');
  const [pgEngagement, setPgEngagement] = useState('0');
  const [pgReels, setPgReels] = useState('0');
  const [pageLoading, setPageLoading] = useState(false);
  const [pageError, setPageError] = useState('');

  const summary = useMemo(() => {
    const connected = accounts.filter((a) => a.status === 'connected').length;
    const attention = accounts.filter((a) => a.status !== 'connected').length;
    return {
      total: accounts.length,
      connected,
      attention,
      pagesCount: pages.length,
    };
  }, [accounts, pages]);

  const pagesByAccount = useMemo(() => {
    const map = new Map<string, FbPage[]>();
    pages.forEach((p) => {
      const list = map.get(p.accountId) ?? [];
      list.push(p);
      map.set(p.accountId, list);
    });
    return map;
  }, [pages]);

  const filteredAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return accounts.filter((acc) => {
      if (statusFilter !== 'all' && acc.status !== statusFilter) return false;
      if (!q) return true;
      return (
        acc.name.toLowerCase().includes(q) ||
        (acc.fbUserId ?? '').toLowerCase().includes(q) ||
        (acc.contact ?? '').toLowerCase().includes(q)
      );
    });
  }, [accounts, searchQuery, statusFilter]);

  const openConnectTokenModal = (
    target: FbAccount | null = null,
    initialError = ''
  ) => {
    setTokenTargetAccount(target);
    setTokenLabel(target?.name ?? '');
    setTokenInput('');
    setShowToken(false);
    setTokenError(initialError);
    setTokenModalOpen(true);
  };

  // One-click sync using stored sealed token; opens modal ONLY if token is missing or rejected by Meta
  const handleSyncAccount = async (account: FbAccount) => {
    const fbUserId = account.fbUserId;
    const hasStored = Boolean(
      fbUserId && (readyTokenHints.has(fbUserId) || sealedTokens.has(fbUserId))
    );
    if (!fbUserId || !hasStored) {
      openConnectTokenModal(
        account,
        'No active stored token found for this account. Paste your token once to save & sync it.'
      );
      return;
    }

    setBusyAccountId(account.id);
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
      setSyncWarnings(syncResult.warnings);
      setExpandedAccountId(saved.accountId);
      await onReload(
        `Synced ${syncResult.account.name} — ${saved.syncedPagesCount} page(s) updated.`
      );
    } catch (err) {
      if (err instanceof MetaTokenError && err.tokenIssue) {
        try {
          await updateFbAccountStatus(userId, account.id, 'token_expiring');
        } catch {
          // Ignore status update error so user still sees the prompt
        }
        await onReload();
        openConnectTokenModal(account, err.message);
      } else {
        setSyncWarnings([
          err instanceof Error
            ? err.message
            : 'Could not sync this account right now. Please try again.',
        ]);
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleTokenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanToken = tokenInput.trim();
    if (cleanToken.length < 20) {
      setTokenError('Please paste a valid Meta access token.');
      return;
    }

    setTokenError('');
    setTokenLoading(true);
    try {
      const syncResult = await callMetaSyncApi(cleanToken);
      const saved = await saveSyncedMetaAccount({
        userId,
        syncResult,
        customLabel: tokenLabel,
        existingAccount: tokenTargetAccount,
        existingPages: pages,
      });

      setSyncWarnings(syncResult.warnings);
      setTokenModalOpen(false);
      setTokenInput('');
      setTokenLabel('');
      setTokenTargetAccount(null);
      setExpandedAccountId(saved.accountId);

      const actionWord = tokenTargetAccount ? 'Synced' : 'Connected';
      await onReload(
        `${actionWord} ${syncResult.account.name} — ${saved.syncedPagesCount} page(s) updated.`
      );
    } catch (err) {
      setTokenError(
        err instanceof Error
          ? err.message
          : 'Could not verify this Facebook access token.'
      );
    } finally {
      setTokenLoading(false);
    }
  };

  const handleSetConnectionStatus = async (
    account: FbAccount,
    nextStatus: FbAccountStatus
  ) => {
    setBusyAccountId(account.id);
    try {
      await updateFbAccountStatus(userId, account.id, nextStatus);
      if (nextStatus === 'disconnected') {
        await deleteSealedToken(userId, account.id);
        if (account.fbUserId) {
          await forgetMetaAccountToken(account.fbUserId);
        }
      }
      const label =
        nextStatus === 'connected' ? 'marked connected' : 'disconnected';
      await onReload(`${account.name} ${label}.`);
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleConfirmUnlink = async () => {
    if (!unlinkTarget) return;
    setUnlinkLoading(true);
    try {
      const childPageIds = (pagesByAccount.get(unlinkTarget.id) ?? []).map(
        (p) => p.id
      );
      if (unlinkTarget.fbUserId) {
        await forgetMetaAccountToken(unlinkTarget.fbUserId);
      }
      await unlinkFbAccountCascade(userId, unlinkTarget.id, childPageIds);
      const removedName = unlinkTarget.name;
      setUnlinkTarget(null);
      if (expandedAccountId === unlinkTarget.id) {
        setExpandedAccountId(null);
      }
      await onReload(`Unlinked ${removedName}.`);
    } finally {
      setUnlinkLoading(false);
    }
  };

  const resetPageModal = () => {
    setPageModalAccount(null);
    setPgName('');
    setPgHandle('');
    setPgId('');
    setPgCategory('Media');
    setPgStatus('active');
    setPgFollowers('0');
    setPgReach('0');
    setPgViews('0');
    setPgEngagement('0');
    setPgReels('0');
    setPageError('');
  };

  const handleAddPageSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pageModalAccount) return;
    if (pgName.trim().length < 2) {
      setPageError('Please enter a Facebook Page name.');
      return;
    }
    setPageError('');
    setPageLoading(true);
    try {
      await addFbPage(userId, {
        accountId: pageModalAccount.id,
        name: pgName,
        handle: pgHandle,
        fbPageId: pgId,
        category: pgCategory,
        status: pgStatus,
        followers: Number(pgFollowers) || 0,
        reach30d: Number(pgReach) || 0,
        views30d: Number(pgViews) || 0,
        engagementRate: Number(pgEngagement) || 0,
        reelsCount: Number(pgReels) || 0,
      });
      const targetName = pgName.trim();
      setExpandedAccountId(pageModalAccount.id);
      resetPageModal();
      await onReload(`Added page "${targetName}".`);
    } catch {
      setPageError('Could not add page. Please verify fields and try again.');
    } finally {
      setPageLoading(false);
    }
  };

  const handleDeletePage = async (page: FbPage) => {
    setBusyPageId(page.id);
    try {
      await removeFbPage(userId, page.id);
      await onReload(`Removed page "${page.name}".`);
    } finally {
      setBusyPageId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
            Accounts
          </h1>
          <p className="mt-1 text-sm text-[#526075]">
            Connect multiple Facebook accounts using a Meta access token to sync
            live Pages, status, and Analytics automatically.
          </p>
        </div>

        <button
          type="button"
          onClick={() => openConnectTokenModal(null)}
          className="min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5 self-start sm:self-auto whitespace-nowrap shrink-0 transition-colors"
        >
          <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Connect with Token</span>
        </button>
      </div>

      {/* Sync warnings from last Graph API pull */}
      {syncWarnings.length > 0 && (
        <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-4 py-3 text-xs text-[#92400E] flex items-start justify-between gap-3">
          <div className="space-y-1">
            {syncWarnings.map((warning, idx) => (
              <p key={idx} className="leading-relaxed">
                {warning}
              </p>
            ))}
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

      {/* 4-column summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#E2E8F0] rounded-xl bg-white divide-y lg:divide-y-0 divide-[#E2E8F0] overflow-hidden">
        {[
          { label: 'Linked accounts', value: summary.total },
          { label: 'Connected', value: summary.connected },
          { label: 'Needs attention', value: summary.attention },
          { label: 'Synced pages', value: summary.pagesCount },
        ].map((item, idx) => (
          <div
            key={item.label}
            className={`p-5 ${idx % 2 === 1 ? 'border-l border-[#E2E8F0]' : ''} ${
              idx >= 2 ? 'lg:border-l lg:border-[#E2E8F0]' : ''
            }`}
          >
            <p className="text-xs font-medium text-[#526075]">{item.label}</p>
            <p className="mt-2 font-mono text-2xl font-medium text-[#0B1220] tabular-nums">
              {item.value.toLocaleString()}
            </p>
          </div>
        ))}
      </div>

      {/* Search & Status Filter */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search
            className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search account name or ID..."
            aria-label="Search linked accounts"
            className="w-full min-h-[40px] rounded-lg border border-[#E2E8F0] bg-white pl-9 pr-3 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
          />
        </div>

        <div
          role="tablist"
          aria-label="Filter accounts by connection status"
          className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#E6ECF3] self-start overflow-x-auto max-w-full"
        >
          {(
            [
              ['all', 'All'],
              ['connected', 'Connected'],
              ['token_expiring', 'Expiring'],
              ['disconnected', 'Disconnected'],
            ] as [StatusFilter, string][]
          ).map(([id, label]) => {
            const active = statusFilter === id;
            return (
              <button
                key={id}
                role="tab"
                aria-selected={active}
                type="button"
                onClick={() => setStatusFilter(id)}
                className={`min-h-[32px] px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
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

      {/* Accounts list */}
      {filteredAccounts.length === 0 ? (
        <div className="rounded-xl border border-[#E2E8F0] bg-white py-16 px-6 text-center flex flex-col items-center">
          <p className="text-sm font-semibold text-[#0B1220]">
            {accounts.length === 0
              ? 'No Facebook accounts connected yet'
              : 'No matching accounts'}
          </p>
          <p className="mt-1.5 text-xs text-[#64748B] max-w-[40ch] leading-relaxed">
            {accounts.length === 0
              ? 'Paste a Meta Graph API access token to pull your real Facebook profile, Pages, followers, and insights.'
              : 'Try clearing your search or selecting another status filter.'}
          </p>
          {accounts.length === 0 && (
            <button
              type="button"
              onClick={() => openConnectTokenModal(null)}
              className="mt-5 min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5"
            >
              <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Connect with Token</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredAccounts.map((account) => {
            const accountPages = pagesByAccount.get(account.id) ?? [];
            const expanded = expandedAccountId === account.id;
            const isBusy = busyAccountId === account.id;

            return (
              <div
                key={account.id}
                className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden"
              >
                <div className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <h2 className="font-display text-base font-bold text-[#0B1220] truncate">
                        {account.name}
                      </h2>
                      <AccountStatusText status={account.status} />
                    </div>
                    <p className="mt-1.5 text-xs text-[#64748B] tabular-nums">
                      {account.fbUserId ? `ID: ${account.fbUserId} · ` : ''}
                      {account.tokenHint ? `Token ${account.tokenHint} · ` : ''}
                      {accountPages.length} {accountPages.length === 1 ? 'page' : 'pages'}
                      {' · '}Synced {formatTimestamp(account.lastCheckedAt)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleSyncAccount(account)}
                      className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#0B1220] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 text-[#1D4ED8] ${isBusy ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{isBusy ? 'Syncing...' : 'Sync / Check'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openConnectTokenModal(account)}
                      className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#526075] hover:text-[#0B1220] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                    >
                      <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Token</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPageModalAccount(account)}
                      className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#0B1220] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5 text-[#526075]" aria-hidden="true" />
                      <span>Add Page</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setExpandedAccountId(expanded ? null : account.id)
                      }
                      className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#526075] hover:text-[#0B1220] inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
                    >
                      <span>Pages ({accountPages.length})</span>
                      {expanded ? (
                        <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                    </button>

                    {account.status === 'connected' ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleSetConnectionStatus(account, 'disconnected')
                        }
                        className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#FEF2F2] text-xs font-medium text-[#526075] hover:text-[#B91C1C] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        Disconnect
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openConnectTokenModal(account)}
                        className="min-h-[36px] px-3 rounded-lg bg-[#0B1220] hover:bg-[#1D4ED8] text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        Reconnect
                      </button>
                    )}

                    <button
                      type="button"
                      aria-label={`Unlink ${account.name}`}
                      onClick={() => setUnlinkTarget(account)}
                      className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#FEF2F2] text-xs font-medium text-[#B91C1C] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Unlink className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Unlink</span>
                    </button>
                  </div>
                </div>

                {/* Expandable child pages list */}
                {expanded && (
                  <div className="border-t border-[#E2E8F0] bg-[#F7F9FC] px-5 py-4">
                    {accountPages.length === 0 ? (
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2">
                        <p className="text-xs text-[#64748B]">
                          No Facebook Pages synced under this account yet.
                        </p>
                        <button
                          type="button"
                          onClick={() => openConnectTokenModal(account)}
                          className="text-xs font-semibold text-[#1D4ED8] hover:text-[#1E40AF] self-start sm:self-auto"
                        >
                          Sync Pages with Token
                        </button>
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="border-b border-[#E2E8F0] text-[#64748B]">
                              <th className="py-2 pr-4 font-medium">Page</th>
                              <th className="py-2 px-3 font-medium">Category</th>
                              <th className="py-2 px-3 font-medium">Status</th>
                              <th className="py-2 px-3 font-medium text-right">Followers</th>
                              <th className="py-2 px-3 font-medium text-right">30d Reach</th>
                              <th className="py-2 px-3 font-medium text-right">30d Views</th>
                              <th className="py-2 px-3 font-medium text-right">Reels</th>
                              <th className="py-2 pl-3 font-medium text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E2E8F0]">
                            {accountPages.map((pg) => (
                              <tr key={pg.id}>
                                <td className="py-2.5 pr-4 whitespace-nowrap">
                                  <div className="flex items-center gap-2.5">
                                    <PageAvatar name={pg.name} pictureUrl={pg.pictureUrl} size="sm" />
                                    <div className="min-w-0">
                                      <span className="font-semibold text-[#0B1220]">
                                        {pg.name}
                                      </span>
                                      {pg.handle && (
                                        <span className="ml-2 text-[#64748B]">
                                          {pg.handle}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-[#526075] whitespace-nowrap">
                                  {pg.category}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  <PageStatusText status={pg.status} />
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-[#0B1220] tabular-nums whitespace-nowrap">
                                  {pg.followers.toLocaleString()}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-[#0B1220] tabular-nums whitespace-nowrap">
                                  {pg.reach30d.toLocaleString()}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-[#0B1220] tabular-nums whitespace-nowrap">
                                  {pg.views30d.toLocaleString()}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-[#0B1220] tabular-nums whitespace-nowrap">
                                  {pg.reelsCount.toLocaleString()}
                                </td>
                                <td className="py-2.5 pl-3 text-right whitespace-nowrap">
                                  <button
                                    type="button"
                                    disabled={busyPageId === pg.id}
                                    onClick={() => setRemovePageTarget(pg)}
                                    aria-label={`Remove ${pg.name}`}
                                    className="inline-flex items-center gap-1 text-[#64748B] hover:text-[#B91C1C] transition-colors disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                    <span>Remove</span>
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Connect / Re-sync with Facebook Access Token Modal */}
      {tokenModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-token-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <button
            type="button"
            aria-label="Close modal"
            onClick={() => !tokenLoading && setTokenModalOpen(false)}
            className="fixed inset-0 bg-[#0B1220]/35 backdrop-blur-[2px]"
          />
          <div className="relative z-10 w-full max-w-[480px] rounded-2xl border border-[#E2E8F0] bg-white p-6 sm:p-8 anim-card-enter">
            <div className="flex items-start justify-between gap-4 mb-5">
              <div>
                <h2
                  id="connect-token-title"
                  className="font-display text-xl font-bold tracking-tight text-[#0B1220]"
                >
                  {tokenTargetAccount
                    ? `Sync ${tokenTargetAccount.name}`
                    : 'Connect with Facebook Token'}
                </h2>
                <p className="mt-1 text-xs text-[#526075] leading-relaxed">
                  Paste your Meta User or System User access token. F10 verifies it
                  on the server and fetches your real Facebook Pages and stats. The
                  raw token is not stored in your browser or database.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                disabled={tokenLoading}
                onClick={() => setTokenModalOpen(false)}
                className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-[#64748B] hover:bg-[#EEF3F8]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mb-5 rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] p-3.5 text-xs text-[#526075] space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[#0B1220]">
                  Where to get a token
                </span>
                <a
                  href="https://developers.facebook.com/tools/explorer/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] hover:text-[#1E40AF]"
                >
                  <span>Graph Explorer</span>
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              </div>
              <p className="leading-relaxed">
                Select permissions:{' '}
                <code className="font-mono text-[11px] text-[#0B1220]">
                  pages_show_list
                </code>
                ,{' '}
                <code className="font-mono text-[11px] text-[#0B1220]">
                  pages_read_engagement
                </code>
                ,{' '}
                <code className="font-mono text-[11px] text-[#0B1220]">
                  read_insights
                </code>
                ,{' '}
                <code className="font-mono text-[11px] text-[#0B1220]">
                  pages_manage_posts
                </code>
                .
              </p>
            </div>

            <form onSubmit={handleTokenSubmit} noValidate className="space-y-4">
              <div>
                <label
                  htmlFor="meta-access-token"
                  className="block text-sm font-medium text-[#0B1220] mb-1.5"
                >
                  Access Token
                </label>
                <div className="relative">
                  <input
                    id="meta-access-token"
                    type={showToken ? 'text' : 'password'}
                    autoFocus
                    required
                    value={tokenInput}
                    disabled={tokenLoading}
                    onChange={(e) => {
                      setTokenInput(e.target.value);
                      if (tokenError) setTokenError('');
                    }}
                    placeholder="EAA..."
                    className="w-full min-h-[44px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] pl-3.5 pr-11 text-sm font-mono text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? 'Hide token' : 'Show token'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 w-8 h-8 inline-flex items-center justify-center rounded-md text-[#64748B] hover:text-[#0B1220]"
                  >
                    {showToken ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="meta-account-label"
                  className="block text-sm font-medium text-[#0B1220] mb-1.5"
                >
                  Custom label{' '}
                  <span className="font-normal text-[#64748B]">(optional)</span>
                </label>
                <input
                  id="meta-account-label"
                  type="text"
                  value={tokenLabel}
                  disabled={tokenLoading}
                  onChange={(e) => setTokenLabel(e.target.value)}
                  placeholder="Leave blank to use your Facebook profile name"
                  className="w-full min-h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3.5 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
                />
              </div>

              {tokenError && (
                <p role="alert" className="text-xs font-medium text-[#B91C1C]">
                  {tokenError}
                </p>
              )}

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={tokenLoading}
                  onClick={() => setTokenModalOpen(false)}
                  className="min-h-[42px] px-4 rounded-lg border border-[#E2E8F0] text-sm font-medium text-[#526075] hover:bg-[#F7F9FC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={tokenLoading}
                  className="min-h-[42px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-sm font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap shrink-0"
                >
                  {tokenLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Syncing Pages...</span>
                    </>
                  ) : (
                    <span>Connect &amp; Sync Pages</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Unlink Confirmation Modal */}
      {unlinkTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlink-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <button
            type="button"
            aria-label="Cancel unlink"
            onClick={() => !unlinkLoading && setUnlinkTarget(null)}
            className="fixed inset-0 bg-[#0B1220]/35 backdrop-blur-[2px]"
          />
          <div className="relative z-10 w-full max-w-[400px] rounded-2xl border border-[#E2E8F0] bg-white p-6 anim-card-enter">
            <h2
              id="unlink-title"
              className="font-display text-lg font-bold text-[#0B1220]"
            >
              Unlink {unlinkTarget.name}?
            </h2>
            <p className="mt-2 text-sm text-[#526075] leading-relaxed">
              This removes the account and any{' '}
              {(pagesByAccount.get(unlinkTarget.id) ?? []).length} synced page
              record(s) from your F10 workspace.
            </p>
            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={unlinkLoading}
                onClick={() => setUnlinkTarget(null)}
                className="min-h-[40px] px-4 rounded-lg border border-[#E2E8F0] text-sm font-medium text-[#526075] hover:bg-[#F7F9FC]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={unlinkLoading}
                onClick={() => void handleConfirmUnlink()}
                className="min-h-[40px] px-4 rounded-lg bg-[#B91C1C] hover:bg-[#991B1B] text-sm font-semibold text-white inline-flex items-center gap-2 disabled:opacity-60"
              >
                {unlinkLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Removing...</span>
                  </>
                ) : (
                  <span>Unlink Account</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Add Page Modal */}
      {pageModalAccount && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-page-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <button
            type="button"
            aria-label="Close modal"
            onClick={() => !pageLoading && resetPageModal()}
            className="fixed inset-0 bg-[#0B1220]/35 backdrop-blur-[2px]"
          />
          <div className="relative z-10 w-full max-w-[480px] max-h-[90vh] overflow-y-auto rounded-2xl border border-[#E2E8F0] bg-white p-6 sm:p-7 anim-card-enter">
            <div className="flex items-start justify-between gap-4 mb-5">
              <div>
                <h2
                  id="add-page-title"
                  className="font-display text-xl font-bold tracking-tight text-[#0B1220]"
                >
                  Add Facebook Page manually
                </h2>
                <p className="mt-1 text-xs text-[#526075]">
                  Under account:{' '}
                  <span className="font-medium text-[#0B1220]">
                    {pageModalAccount.name}
                  </span>
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                disabled={pageLoading}
                onClick={resetPageModal}
                className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-[#64748B] hover:bg-[#EEF3F8]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAddPageSubmit} noValidate className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="pg-name"
                    className="block text-xs font-medium text-[#0B1220] mb-1.5"
                  >
                    Page name
                  </label>
                  <input
                    id="pg-name"
                    type="text"
                    required
                    value={pgName}
                    onChange={(e) => setPgName(e.target.value)}
                    placeholder="e.g. Daily Clips"
                    className="w-full min-h-[40px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-sm text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="pg-handle"
                    className="block text-xs font-medium text-[#0B1220] mb-1.5"
                  >
                    Handle <span className="font-normal text-[#64748B]">(optional)</span>
                  </label>
                  <input
                    id="pg-handle"
                    type="text"
                    value={pgHandle}
                    onChange={(e) => setPgHandle(e.target.value)}
                    placeholder="@dailyclips"
                    className="w-full min-h-[40px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-sm text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid sm:grid-cols-3 gap-4">
                <div>
                  <label
                    htmlFor="pg-category"
                    className="block text-xs font-medium text-[#0B1220] mb-1.5"
                  >
                    Category
                  </label>
                  <input
                    id="pg-category"
                    type="text"
                    value={pgCategory}
                    onChange={(e) => setPgCategory(e.target.value)}
                    className="w-full min-h-[40px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-sm text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="pg-status"
                    className="block text-xs font-medium text-[#0B1220] mb-1.5"
                  >
                    Status
                  </label>
                  <CustomSelect<FbPageStatus>
                    id="pg-status"
                    value={pgStatus}
                    onChange={(val) => setPgStatus(val)}
                    size="sm"
                    menuMinWidth={190}
                    options={[
                      { value: 'active', label: 'Active', dotTone: 'green' },
                      { value: 'paused', label: 'Paused', dotTone: 'amber' },
                      { value: 'restricted', label: 'Restricted', dotTone: 'red' },
                    ]}
                  />
                </div>
                <div>
                  <label
                    htmlFor="pg-fbid"
                    className="block text-xs font-medium text-[#0B1220] mb-1.5"
                  >
                    Page ID <span className="font-normal text-[#64748B]">(opt)</span>
                  </label>
                  <input
                    id="pg-fbid"
                    type="text"
                    value={pgId}
                    onChange={(e) => setPgId(e.target.value)}
                    placeholder="109382..."
                    className="w-full min-h-[40px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-sm font-mono text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-[#E2E8F0]">
                <p className="text-xs font-medium text-[#526075] mb-3">Metrics</p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div>
                    <label
                      htmlFor="pg-followers"
                      className="block text-[11px] text-[#526075] mb-1"
                    >
                      Followers
                    </label>
                    <input
                      id="pg-followers"
                      type="number"
                      min="0"
                      value={pgFollowers}
                      onChange={(e) => setPgFollowers(e.target.value)}
                      className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pg-reach"
                      className="block text-[11px] text-[#526075] mb-1"
                    >
                      30d Reach
                    </label>
                    <input
                      id="pg-reach"
                      type="number"
                      min="0"
                      value={pgReach}
                      onChange={(e) => setPgReach(e.target.value)}
                      className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pg-views"
                      className="block text-[11px] text-[#526075] mb-1"
                    >
                      30d Views
                    </label>
                    <input
                      id="pg-views"
                      type="number"
                      min="0"
                      value={pgViews}
                      onChange={(e) => setPgViews(e.target.value)}
                      className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pg-eng"
                      className="block text-[11px] text-[#526075] mb-1"
                    >
                      Engagement %
                    </label>
                    <input
                      id="pg-eng"
                      type="number"
                      min="0"
                      max="100"
                      step="0.1"
                      value={pgEngagement}
                      onChange={(e) => setPgEngagement(e.target.value)}
                      className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pg-reels"
                      className="block text-[11px] text-[#526075] mb-1"
                    >
                      Reels count
                    </label>
                    <input
                      id="pg-reels"
                      type="number"
                      min="0"
                      value={pgReels}
                      onChange={(e) => setPgReels(e.target.value)}
                      className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 text-sm font-mono tabular-nums text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {pageError && (
                <p role="alert" className="text-xs font-medium text-[#B91C1C]">
                  {pageError}
                </p>
              )}

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={pageLoading}
                  onClick={resetPageModal}
                  className="min-h-[40px] px-4 rounded-lg border border-[#E2E8F0] text-sm font-medium text-[#526075] hover:bg-[#F7F9FC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={pageLoading}
                  className="min-h-[40px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-sm font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap shrink-0"
                >
                  {pageLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>Add Page</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(removePageTarget)}
        title={removePageTarget ? `Remove "${removePageTarget.name}"?` : 'Remove page?'}
        description="This will remove the Page from your F10 workspace along with its saved tags and stats. You can bring it back later by re-syncing the account."
        confirmLabel="Remove Page"
        busy={Boolean(removePageTarget && busyPageId === removePageTarget.id)}
        onCancel={() => setRemovePageTarget(null)}
        onConfirm={() => {
          if (!removePageTarget) return;
          const target = removePageTarget;
          void handleDeletePage(target).finally(() => setRemovePageTarget(null));
        }}
      />
    </div>
  );
}
