import { useState, useEffect, useMemo, type FormEvent } from 'react';
import { signOut, type User } from 'firebase/auth';
import {
  Activity,
  BarChart3,
  Check,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  Search,
  UserCheck,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import { CustomSelect } from './ui/CustomSelect';
import { ConfirmDialog } from './ui/ConfirmDialog';
import {
  auth,
  createAccountAsAdmin,
  fetchAdminDashboardData,
  updateAccountStatusAsAdmin,
  type AdminEvent,
  type AdminEventType,
  type SiteStats,
  type UserProfile,
  type UserRole,
  type UserStatus,
} from '../firebase';

interface AdminPanelProps {
  user: User;
  onNavigateHome: () => void;
  onNavigateWorkspace: () => void;
}

type AdminTab = 'overview' | 'accounts' | 'activity';
type StatusFilter = 'all' | UserStatus;
type EventFilter = 'all' | AdminEventType;

function formatDate(ts: { toDate: () => Date } | null | undefined): string {
  if (!ts) return 'Just now';
  try {
    return ts.toDate().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return '—';
  }
}

function formatDateTime(ts: { toDate: () => Date } | null | undefined): string {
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

function formatEventLabel(type: AdminEventType): string {
  if (type === 'account_created') return 'Created';
  if (type === 'account_suspended') return 'Suspended';
  if (type === 'account_activated') return 'Activated';
  return 'Role updated';
}

function generateStrongPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%&*';
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

function formatProvisionError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  if (code === 'auth/email-already-in-use') {
    return 'An account with this email already exists in Firebase Authentication.';
  }
  if (code === 'auth/invalid-email') {
    return 'Please enter a valid email address.';
  }
  if (code === 'auth/weak-password') {
    return 'Password must be at least 6 characters.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Enable Email/Password sign-in in Firebase Console first.';
  }
  return error instanceof Error ? error.message : 'Failed to create account.';
}

export function AdminPanel({ user, onNavigateHome, onNavigateWorkspace }: AdminPanelProps) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [users, setUsers] = useState<UserProfile[]>([]);
  const [stats, setStats] = useState<SiteStats>({
    totalVisits: 0,
    loginChecks: 0,
    successfulLogins: 0,
    updatedAt: null,
  });
  const [events, setEvents] = useState<AdminEvent[]>([]);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [suspendTarget, setSuspendTarget] = useState<UserProfile | null>(null);

  // Create Account Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('member');
  const [showPassword, setShowPassword] = useState(false);
  const [createLoading, setCreateLoading] = useState(false);
  const [createError, setCreateError] = useState('');
  const [toastMessage, setToastMessage] = useState('');

  const showToast = (msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? '' : curr));
    }, 3600);
  };

  const loadData = async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setLoadError('');
    try {
      const data = await fetchAdminDashboardData();
      setUsers(data.users);
      setStats(data.stats);
      setEvents(data.events);
    } catch {
      setLoadError(
        'Could not load admin data. Confirm this account has administrator access in Firestore.'
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void loadData(false);
  }, []);

  const derivedMetrics = useMemo(() => {
    const total = users.length;
    const active = users.filter((u) => u.status === 'active').length;
    const suspended = users.filter((u) => u.status === 'suspended').length;
    const admins = users.filter((u) => u.role === 'admin').length;
    const conversion =
      stats.loginChecks > 0
        ? Math.min(100, Math.round((stats.successfulLogins / stats.loginChecks) * 100))
        : 0;
    return { total, active, suspended, admins, conversion };
  }, [users, stats]);

  // Real 7-day account creation distribution computed strictly from Firestore users[]
  const sevenDaySeries = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const buckets: { label: string; key: string; count: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      buckets.push({
        key: d.toISOString().slice(0, 10),
        label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        count: 0,
      });
    }
    const indexByKey = new Map(buckets.map((b, i) => [b.key, i]));
    users.forEach((u) => {
      if (!u.createdAt) return;
      try {
        const key = u.createdAt.toDate().toISOString().slice(0, 10);
        const idx = indexByKey.get(key);
        if (idx !== undefined) buckets[idx].count += 1;
      } catch {
        // Ignore malformed timestamp
      }
    });
    const maxCount = Math.max(1, ...buckets.map((b) => b.count));
    return { buckets, maxCount };
  }, [users]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter !== 'all' && u.status !== statusFilter) return false;
      if (!q) return true;
      return (
        u.displayName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
      );
    });
  }, [users, searchQuery, statusFilter]);

  const filteredEvents = useMemo(() => {
    if (eventFilter === 'all') return events;
    return events.filter((e) => e.type === eventFilter);
  }, [events, eventFilter]);

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault();
    const cleanName = newName.trim();
    const cleanEmail = newEmail.trim().toLowerCase();

    if (cleanName.length < 2) {
      setCreateError('Please enter the user’s full name.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setCreateError('Please enter a valid email address.');
      return;
    }
    if (newPassword.length < 6) {
      setCreateError('Password must be at least 6 characters long.');
      return;
    }

    setCreateError('');
    setCreateLoading(true);
    try {
      await createAccountAsAdmin({
        displayName: cleanName,
        email: cleanEmail,
        password: newPassword,
        role: newRole,
      });
      setModalOpen(false);
      setNewName('');
      setNewEmail('');
      setNewPassword('');
      setNewRole('member');
      setShowPassword(false);
      showToast(`Account created for ${cleanEmail}.`);
      await loadData(true);
    } catch (err) {
      setCreateError(formatProvisionError(err));
    } finally {
      setCreateLoading(false);
    }
  };

  const handleToggleStatus = async (target: UserProfile) => {
    if (target.uid === user.uid) {
      showToast('You cannot suspend your own active admin session.');
      return;
    }
    const nextStatus: UserStatus =
      target.status === 'active' ? 'suspended' : 'active';
    setBusyUid(target.uid);
    try {
      await updateAccountStatusAsAdmin({ target, nextStatus });
      showToast(
        nextStatus === 'active'
          ? `${target.email} reactivated.`
          : `${target.email} suspended.`
      );
      await loadData(true);
    } catch {
      showToast('Could not update account status.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleSignOut = async () => {
    await signOut(auth);
    onNavigateHome();
  };

  const NAV_ITEMS: { id: AdminTab; label: string; icon: typeof BarChart3 }[] = [
    { id: 'overview', label: 'Overview', icon: BarChart3 },
    { id: 'accounts', label: 'Accounts', icon: Users },
    { id: 'activity', label: 'Activity', icon: Activity },
  ];

  const activeTabLabel =
    NAV_ITEMS.find((item) => item.id === tab)?.label ?? 'Overview';

  return (
    <div className="min-h-screen flex bg-[#F7F9FC] text-[#0B1220]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-[248px] shrink-0 flex-col border-r border-[#E2E8F0] bg-white">
        <div className="h-16 px-6 flex items-center justify-between border-b border-[#E2E8F0]">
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
          aria-label="Admin navigation"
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
          <div className="mt-4 pt-4 border-t border-[#E2E8F0]">
            <button
              type="button"
              onClick={onNavigateWorkspace}
              className="w-full min-h-[40px] px-3 rounded-lg flex items-center gap-3 text-sm font-medium text-[#526075] hover:bg-[#F7F9FC] hover:text-[#0B1220] transition-colors whitespace-nowrap shrink-0"
            >
              <span>Open Workspace</span>
            </button>
          </div>
        </nav>

        <div className="p-4 border-t border-[#E2E8F0]">
          <p className="text-xs font-medium text-[#0B1220] truncate">
            {user.email}
          </p>
          <p className="text-[11px] text-[#64748B] mt-0.5">Administrator</p>
          <button
            type="button"
            onClick={handleSignOut}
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
            </nav>
            <div className="p-4 border-t border-[#E2E8F0]">
              <p className="text-xs font-medium text-[#0B1220] truncate">
                {user.email}
              </p>
              <button
                type="button"
                onClick={handleSignOut}
                className="mt-3 w-full min-h-[40px] px-3 rounded-lg border border-[#E2E8F0] text-xs font-medium text-[#526075] inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, max 2 primary actions on right */}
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
              <span className="text-[#64748B] whitespace-nowrap shrink-0">Admin</span>
              <span className="text-[#CBD5E1]" aria-hidden="true">/</span>
              <span className="font-semibold text-[#0B1220] truncate">
                {activeTabLabel}
              </span>
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadData(true)}
              disabled={refreshing}
              aria-label="Refresh statistics"
              className="min-h-[38px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#526075] hover:text-[#0B1220] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setCreateError('');
                setModalOpen(true);
              }}
              className="min-h-[38px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Create Account</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-5 lg:p-8 max-w-[1200px] w-full mx-auto">
          {toastMessage && (
            <div
              role="status"
              className="mb-6 rounded-lg border border-[#DCE3EC] bg-white px-4 py-3 text-sm text-[#0B1220] flex items-center justify-between gap-3"
            >
              <span className="flex items-center gap-2">
                <Check className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
                {toastMessage}
              </span>
              <button
                type="button"
                aria-label="Dismiss message"
                onClick={() => setToastMessage('')}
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
          ) : tab === 'overview' ? (
            <div className="space-y-8">
              <div>
                <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
                  Overview
                </h1>
                <p className="mt-1 text-sm text-[#526075]">
                  Live site statistics and account access summary.
                </p>
              </div>

              {/* 4-column flat KPI strip */}
              <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#E2E8F0] rounded-xl bg-white divide-y lg:divide-y-0 divide-[#E2E8F0] overflow-hidden">
                {[
                  {
                    label: 'Site visits',
                    value: stats.totalVisits.toLocaleString(),
                    meta: 'Recorded sessions',
                  },
                  {
                    label: 'Successful logins',
                    value: stats.successfulLogins.toLocaleString(),
                    meta: `${derivedMetrics.conversion}% of ${stats.loginChecks} checks`,
                  },
                  {
                    label: 'Total accounts',
                    value: derivedMetrics.total.toLocaleString(),
                    meta: `${derivedMetrics.admins} admin`,
                  },
                  {
                    label: 'Active accounts',
                    value: derivedMetrics.active.toLocaleString(),
                    meta: `${derivedMetrics.suspended} suspended`,
                  },
                ].map((kpi, idx) => (
                  <div
                    key={kpi.label}
                    className={`p-5 lg:p-6 ${
                      idx % 2 === 1 ? 'border-l border-[#E2E8F0]' : ''
                    } ${idx >= 2 ? 'lg:border-l lg:border-[#E2E8F0]' : ''}`}
                  >
                    <p className="text-xs font-medium text-[#526075]">
                      {kpi.label}
                    </p>
                    <p className="mt-2 font-mono text-2xl lg:text-[28px] font-medium text-[#0B1220] tabular-nums tracking-tight">
                      {kpi.value}
                    </p>
                    <p className="mt-1 text-xs text-[#64748B] tabular-nums">
                      {kpi.meta}
                    </p>
                  </div>
                ))}
              </div>

              <div className="grid lg:grid-cols-12 gap-6">
                {/* 7-day Account Creation Chart */}
                <section className="lg:col-span-7 rounded-xl border border-[#E2E8F0] bg-white p-6">
                  <div className="flex items-baseline justify-between gap-4 mb-6">
                    <div>
                      <h2 className="font-display text-base font-semibold text-[#0B1220]">
                        Accounts created (last 7 days)
                      </h2>
                      <p className="text-xs text-[#64748B] mt-0.5">
                        Grouped from live Firestore user profiles
                      </p>
                    </div>
                  </div>

                  <div className="h-[190px] flex items-end gap-3 pt-4 border-b border-[#E2E8F0]">
                    {sevenDaySeries.buckets.map((bucket) => {
                      const heightPct =
                        bucket.count > 0
                          ? Math.max(12, Math.round((bucket.count / sevenDaySeries.maxCount) * 100))
                          : 3;
                      return (
                        <div
                          key={bucket.key}
                          className="flex-1 h-full flex flex-col justify-end items-center gap-2"
                        >
                          <span className="text-[11px] font-mono text-[#526075] tabular-nums">
                            {bucket.count > 0 ? bucket.count : ''}
                          </span>
                          <div
                            title={`${bucket.label}: ${bucket.count} account(s)`}
                            className={`w-full max-w-[38px] rounded-t-md transition-transform duration-300 ${
                              bucket.count > 0 ? 'bg-[#1D4ED8]' : 'bg-[#E2E8F0]'
                            }`}
                            style={{ height: `${heightPct}%` }}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-2.5 flex gap-3">
                    {sevenDaySeries.buckets.map((bucket) => (
                      <span
                        key={bucket.key}
                        className="flex-1 text-center text-[10px] font-mono text-[#64748B] tabular-nums truncate"
                      >
                        {bucket.label}
                      </span>
                    ))}
                  </div>
                </section>

                {/* Status & Recent Activity */}
                <section className="lg:col-span-5 rounded-xl border border-[#E2E8F0] bg-white p-6 flex flex-col">
                  <div className="flex items-center justify-between mb-4">
                    <h2 className="font-display text-base font-semibold text-[#0B1220]">
                      Recent activity
                    </h2>
                    <button
                      type="button"
                      onClick={() => setTab('activity')}
                      className="text-xs font-medium text-[#1D4ED8] hover:text-[#1E40AF]"
                    >
                      View all
                    </button>
                  </div>

                  {events.length === 0 ? (
                    <div className="flex-1 flex flex-col items-center justify-center text-center py-10">
                      <p className="text-sm font-medium text-[#0B1220]">
                        No activity yet
                      </p>
                      <p className="mt-1 text-xs text-[#64748B] max-w-[24ch]">
                        Account creations and status changes will appear here.
                      </p>
                    </div>
                  ) : (
                    <ul className="divide-y divide-[#E2E8F0]">
                      {events.slice(0, 5).map((evt) => (
                        <li key={evt.id} className="py-3 first:pt-0 last:pb-0">
                          <p className="text-sm text-[#0B1220] leading-snug">
                            {evt.summary}
                          </p>
                          <p className="mt-1 text-xs text-[#64748B] font-mono tabular-nums">
                            {formatEventLabel(evt.type)} · {formatDateTime(evt.createdAt)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            </div>
          ) : tab === 'accounts' ? (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                <div>
                  <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
                    Accounts
                  </h1>
                  <p className="mt-1 text-sm text-[#526075]">
                    Only accounts created or enabled here can sign in to F10.
                  </p>
                </div>
                <span className="text-xs font-mono text-[#64748B] tabular-nums">
                  {filteredUsers.length} shown · {users.length} total
                </span>
              </div>

              {/* Search + segmented filter bar */}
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
                    placeholder="Search name or email..."
                    aria-label="Search accounts"
                    className="w-full min-h-[40px] rounded-lg border border-[#E2E8F0] bg-white pl-9 pr-3 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>

                <div
                  role="tablist"
                  aria-label="Filter accounts by status"
                  className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#E6ECF3] self-start"
                >
                  {(['all', 'active', 'suspended'] as StatusFilter[]).map((opt) => {
                    const active = opt === statusFilter;
                    return (
                      <button
                        key={opt}
                        role="tab"
                        aria-selected={active}
                        type="button"
                        onClick={() => setStatusFilter(opt)}
                        className={`min-h-[32px] px-3 text-xs font-medium rounded-md capitalize transition-colors whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-white text-[#0B1220] shadow-xs'
                            : 'text-[#526075] hover:text-[#0B1220]'
                        }`}
                      >
                        {opt}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Accounts table */}
              <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
                {filteredUsers.length === 0 ? (
                  <div className="py-16 px-6 text-center flex flex-col items-center">
                    <p className="text-sm font-semibold text-[#0B1220]">
                      {users.length === 0
                        ? 'No accounts created yet'
                        : 'No matching accounts'}
                    </p>
                    <p className="mt-1 text-xs text-[#64748B] max-w-[36ch]">
                      {users.length === 0
                        ? 'Create the first authorized F10 account to let a user sign in.'
                        : 'Try clearing your search or switching the status filter.'}
                    </p>
                    {users.length === 0 && (
                      <button
                        type="button"
                        onClick={() => setModalOpen(true)}
                        className="mt-5 min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5"
                      >
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Create First Account</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E2E8F0] bg-[#F7F9FC] text-xs font-medium text-[#526075]">
                          <th className="py-3 px-5">Name</th>
                          <th className="py-3 px-5">Email</th>
                          <th className="py-3 px-5">Role</th>
                          <th className="py-3 px-5">Status</th>
                          <th className="py-3 px-5 text-right">Created</th>
                          <th className="py-3 px-5 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E2E8F0] text-sm">
                        {filteredUsers.map((account) => {
                          const isSelf = account.uid === user.uid;
                          const isBusy = busyUid === account.uid;
                          return (
                            <tr
                              key={account.uid}
                              className="hover:bg-[#F7F9FC]/70 transition-colors"
                            >
                              <td className="py-3 px-5 font-medium text-[#0B1220] whitespace-nowrap">
                                {account.displayName}
                              </td>
                              <td className="py-3 px-5 text-[#526075] whitespace-nowrap">
                                {account.email}
                              </td>
                              <td className="py-3 px-5 text-xs text-[#526075] capitalize whitespace-nowrap">
                                {account.role}
                              </td>
                              <td className="py-3 px-5 whitespace-nowrap">
                                <span
                                  className={`text-xs font-medium ${
                                    account.status === 'active'
                                      ? 'text-[#15803D]'
                                      : 'text-[#B91C1C]'
                                  }`}
                                >
                                  {account.status === 'active' ? 'Active' : 'Suspended'}
                                </span>
                              </td>
                              <td className="py-3 px-5 text-right text-xs font-mono text-[#64748B] tabular-nums whitespace-nowrap">
                                {formatDate(account.createdAt)}
                              </td>
                              <td className="py-3 px-5 text-right whitespace-nowrap">
                                {isSelf ? (
                                  <span className="text-xs text-[#94A3B8]">Current</span>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                      if (account.status === 'active') {
                                        setSuspendTarget(account);
                                      } else {
                                        void handleToggleStatus(account);
                                      }
                                    }}
                                    className="min-h-[32px] px-2.5 rounded-md border border-[#E2E8F0] hover:bg-[#EEF3F8] text-xs font-medium text-[#0B1220] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                                  >
                                    {isBusy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : account.status === 'active' ? (
                                      <>
                                        <UserMinus className="w-3.5 h-3.5 text-[#B91C1C]" aria-hidden="true" />
                                        <span>Suspend</span>
                                      </>
                                    ) : (
                                      <>
                                        <UserCheck className="w-3.5 h-3.5 text-[#15803D]" aria-hidden="true" />
                                        <span>Activate</span>
                                      </>
                                    )}
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                <div>
                  <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
                    Activity
                  </h1>
                  <p className="mt-1 text-sm text-[#526075]">
                    Immutable audit log of administrator account actions.
                  </p>
                </div>

                <div
                  role="tablist"
                  aria-label="Filter activity events"
                  className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#E6ECF3] self-start overflow-x-auto max-w-full"
                >
                  {(
                    [
                      ['all', 'All'],
                      ['account_created', 'Created'],
                      ['account_suspended', 'Suspended'],
                      ['account_activated', 'Activated'],
                    ] as [EventFilter, string][]
                  ).map(([id, label]) => {
                    const active = eventFilter === id;
                    return (
                      <button
                        key={id}
                        role="tab"
                        aria-selected={active}
                        type="button"
                        onClick={() => setEventFilter(id)}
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

              <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
                {filteredEvents.length === 0 ? (
                  <div className="py-16 px-6 text-center">
                    <p className="text-sm font-semibold text-[#0B1220]">
                      No recorded events
                    </p>
                    <p className="mt-1 text-xs text-[#64748B]">
                      New account provisioning and status changes are logged automatically.
                    </p>
                  </div>
                ) : (
                  <ul className="divide-y divide-[#E2E8F0]">
                    {filteredEvents.map((evt) => (
                      <li
                        key={evt.id}
                        className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <p className="text-sm text-[#0B1220]">{evt.summary}</p>
                          <p className="mt-0.5 text-xs text-[#64748B]">
                            {formatEventLabel(evt.type)} · By {evt.actorEmail}
                          </p>
                        </div>
                        <span className="text-xs font-mono text-[#64748B] tabular-nums whitespace-nowrap shrink-0">
                          {formatDateTime(evt.createdAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Create Account Modal */}
      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-account-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <button
            type="button"
            aria-label="Close dialog"
            onClick={() => !createLoading && setModalOpen(false)}
            className="fixed inset-0 bg-[#0B1220]/35 backdrop-blur-[2px]"
          />
          <div className="relative z-10 w-full max-w-[440px] rounded-2xl border border-[#E2E8F0] bg-white p-6 sm:p-8 anim-card-enter">
            <div className="flex items-start justify-between gap-4 mb-6">
              <div>
                <h2
                  id="create-account-title"
                  className="font-display text-xl font-bold tracking-tight text-[#0B1220]"
                >
                  Create account
                </h2>
                <p className="mt-1 text-xs text-[#526075]">
                  Provision login access and enable email lookup immediately.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                disabled={createLoading}
                onClick={() => setModalOpen(false)}
                className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-[#64748B] hover:text-[#0B1220] hover:bg-[#EEF3F8]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateAccount} noValidate className="space-y-4">
              <div>
                <label
                  htmlFor="new-name"
                  className="block text-sm font-medium text-[#0B1220] mb-1.5"
                >
                  Full name
                </label>
                <input
                  id="new-name"
                  type="text"
                  required
                  value={newName}
                  disabled={createLoading}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Tariq Hasan"
                  className="w-full min-h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3.5 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="new-email"
                  className="block text-sm font-medium text-[#0B1220] mb-1.5"
                >
                  Email address
                </label>
                <input
                  id="new-email"
                  type="email"
                  required
                  value={newEmail}
                  disabled={createLoading}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="member@company.com"
                  className="w-full min-h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3.5 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="new-password"
                    className="block text-sm font-medium text-[#0B1220]"
                  >
                    Password
                  </label>
                  <button
                    type="button"
                    disabled={createLoading}
                    onClick={() => {
                      setNewPassword(generateStrongPassword());
                      setShowPassword(true);
                    }}
                    className="text-xs font-medium text-[#1D4ED8] hover:text-[#1E40AF]"
                  >
                    Generate
                  </button>
                </div>
                <div className="relative">
                  <input
                    id="new-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={newPassword}
                    disabled={createLoading}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Minimum 6 characters"
                    className="w-full min-h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] pl-3.5 pr-10 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 inline-flex items-center justify-center rounded-md text-[#64748B] hover:text-[#0B1220]"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="new-role"
                  className="block text-sm font-medium text-[#0B1220] mb-1.5"
                >
                  Role
                </label>
                <CustomSelect<UserRole>
                  id="new-role"
                  value={newRole}
                  disabled={createLoading}
                  onChange={(val) => setNewRole(val)}
                  options={[
                    {
                      value: 'member',
                      label: 'Member',
                      description: 'Standard workspace access for Accounts, Post & Analytics',
                      dotTone: 'slate',
                    },
                    {
                      value: 'admin',
                      label: 'Admin',
                      description: 'Full console access and user management',
                      dotTone: 'cobalt',
                    },
                  ]}
                />
                {newRole === 'admin' && (
                  <p className="mt-1.5 text-[11px] text-[#64748B] leading-snug">
                    After creating an Admin profile, also add their UID to the
                    Firestore <code className="font-mono">admins</code> collection
                    for full console permissions.
                  </p>
                )}
              </div>

              {createError && (
                <p role="alert" className="text-xs font-medium text-[#B91C1C]">
                  {createError}
                </p>
              )}

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={createLoading}
                  onClick={() => setModalOpen(false)}
                  className="min-h-[42px] px-4 rounded-lg border border-[#E2E8F0] text-sm font-medium text-[#526075] hover:text-[#0B1220] hover:bg-[#F7F9FC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createLoading}
                  className="min-h-[42px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-sm font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap shrink-0"
                >
                  {createLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Creating...</span>
                    </>
                  ) : (
                    <span>Create Account</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(suspendTarget)}
        title={suspendTarget ? `Suspend ${suspendTarget.displayName}?` : 'Suspend user?'}
        description={
          suspendTarget
            ? `${suspendTarget.email} will lose access to their F10 workspace until reactivated.`
            : ''
        }
        confirmLabel="Suspend User"
        tone="danger"
        busy={Boolean(suspendTarget && busyUid === suspendTarget.uid)}
        onCancel={() => setSuspendTarget(null)}
        onConfirm={() => {
          if (!suspendTarget) return;
          const target = suspendTarget;
          void handleToggleStatus(target).finally(() => setSuspendTarget(null));
        }}
      />
    </div>
  );
}
