import {
  useState,
  useEffect,
  useMemo,
  useRef,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Clock,
  CloudUpload,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Layers,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { PagePickerModal } from './PagePickerModal';
import { PageAvatar } from '../ui/PageAvatar';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { CustomSelect } from '../ui/CustomSelect';
import {
  checkScheduledReelStatuses,
  deleteR2Object,
  deleteReelPost,
  deleteReelScheduleJob,
  enqueueReelScheduleJob,
  fetchR2Status,
  fetchReelPosts,
  fetchReelScheduleJobs,
  MetaTokenError,
  publishReelFromR2Url,
  recordReelPost,
  saveSealedToken,
  tickReelScheduleJob,
  updateFbAccountStatus,
  updateReelPostStatus,
  uploadVideoToR2,
  type FbAccount,
  type FbPage,
  type R2StatusInfo,
  type ReelPost,
  type ReelPostStatus,
  type ReelQueueJob,
} from '../../workspaceApi';

interface PostSectionProps {
  userId: string;
  accounts: FbAccount[];
  pages: FbPage[];
  sealedTokens: Map<string, string>;
  readyTokenHints: Map<string, string>;
  onOpenAccounts: () => void;
  onReload: (toast?: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

type PublishMode = 'PUBLISHED' | 'DRAFT' | 'SCHEDULED';
type ItemUploadState = 'queued' | 'uploading' | 'ready' | 'error';

interface PagePublishResult {
  pageDocId: string;
  fbPageId: string;
  pageName: string;
  status: ReelPostStatus;
  videoId?: string;
  permalinkUrl?: string | null;
  errorMessage?: string;
}

interface QueuedVideoItem {
  id: string;
  file: File;
  previewUrl: string;
  caption: string;
  selectedPageIds: string[];
  uploadState: ItemUploadState;
  uploadPercent: number;
  uploadedBytes: number;
  uploadError?: string;
  objectKey?: string;
  isPublishing: boolean;
  results: PagePublishResult[];
}

type ScheduledJobStatus = 'waiting' | 'publishing' | 'done' | 'failed' | 'canceled';

interface RawPublishJob {
  itemId: string;
  pageDocId: string;
  fbPageId: string;
  pageName: string;
  accountId: string;
  objectKey: string;
  fileName: string;
  caption: string;
  videoState: PublishMode;
  scheduledPublishTime?: number;
}

interface ScheduledPostJob extends RawPublishJob {
  id: string;
  scheduledAt: number;
  status: ScheduledJobStatus;
  videoId?: string;
  permalinkUrl?: string | null;
  errorMessage?: string;
}

const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB direct Cloudflare R2 limit
const NUMERIC_ID_RE = /^\d{5,32}$/;
const MAX_CONCURRENT_R2_UPLOADS = 2;
const SPAM_SHIELD_WINDOW_MS = 10 * 60 * 1000; // Mandatory 10-minute randomized spread
const REEL_MIN_SCHEDULE_LEAD_MS = 10 * 60 * 1000; // Strict 10-minute minimum lead time
const REEL_MAX_SCHEDULE_AHEAD_MS = 29 * 24 * 60 * 60 * 1000; // Meta 29-day API cap

const DEFAULT_REEL_TIME_PRESETS: Record<number, string[]> = {
  1: ['10:00'],
  2: ['10:00', '19:00'],
  3: ['09:00', '14:00', '20:00'],
  4: ['08:30', '12:30', '16:30', '20:30'],
  5: ['08:00', '11:00', '14:00', '17:00', '20:30'],
  6: ['08:00', '10:30', '13:00', '15:30', '18:00', '21:00'],
  7: ['07:30', '10:00', '12:30', '15:00', '17:30', '19:30', '21:30'],
  8: ['07:00', '09:00', '11:00', '13:00', '15:00', '17:30', '19:30', '21:30'],
  9: ['07:00', '08:45', '10:30', '12:15', '14:00', '16:00', '18:00', '19:45', '21:30'],
  10: ['07:00', '08:30', '10:00', '11:30', '13:00', '14:30', '16:00', '18:00', '19:30', '21:30'],
  11: ['06:30', '08:00', '09:30', '11:00', '12:30', '14:00', '15:30', '17:00', '18:30', '20:00', '21:30'],
  12: ['06:30', '07:45', '09:00', '10:30', '12:00', '13:30', '15:00', '16:30', '18:00', '19:15', '20:30', '21:45'],
};

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatScheduleSlot(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatRelativeWait(targetMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hrs < 24) return `${hrs}h ${remMin}m`;
  const days = Math.floor(hrs / 24);
  const remHr = hrs % 24;
  return `${days}d ${remHr}h`;
}

function buildReelScheduleTimestamps(params: {
  count: number;
  startDate: string;
  timeSlots: string[];
  nowMs: number;
}): {
  timestamps: number[];
  movedToOneHour: number;
  movedFlags: boolean[];
  overflowCount: number;
} {
  const { count, startDate, timeSlots, nowMs } = params;
  if (count <= 0) {
    return { timestamps: [], movedToOneHour: 0, movedFlags: [], overflowCount: 0 };
  }
  const parsedDate = startDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!parsedDate) {
    return { timestamps: [], movedToOneHour: 0, movedFlags: [], overflowCount: 0 };
  }
  const year = Number(parsedDate[1]);
  const month = Number(parsedDate[2]) - 1;
  const day = Number(parsedDate[3]);

  const sortedMinutes = timeSlots
    .map((slot) => {
      const m = slot.match(/^(\d{1,2}):(\d{2})$/);
      if (!m) return null;
      return {
        hh: Math.max(0, Math.min(23, Number(m[1]))),
        mm: Math.max(0, Math.min(59, Number(m[2]))),
        total: Number(m[1]) * 60 + Number(m[2]),
      };
    })
    .filter((x): x is { hh: number; mm: number; total: number } => x !== null)
    .sort((a, b) => a.total - b.total);

  if (sortedMinutes.length === 0) {
    return { timestamps: [], movedToOneHour: 0, movedFlags: [], overflowCount: 0 };
  }

  const minAllowedMs = nowMs + REEL_MIN_SCHEDULE_LEAD_MS;
  const oneHourLaterMs = nowMs + 60 * 60 * 1000;
  const maxAllowedMs = nowMs + REEL_MAX_SCHEDULE_AHEAD_MS;
  const timestamps: number[] = [];
  const movedFlags: boolean[] = [];
  let movedToOneHour = 0;
  let dayOffset = 0;

  while (timestamps.length < count && dayOffset < 60) {
    for (const slot of sortedMinutes) {
      if (timestamps.length >= count) break;
      const candidate = new Date(year, month, day + dayOffset, slot.hh, slot.mm, 0, 0);
      const ms = candidate.getTime();
      if (ms < minAllowedMs) {
        const adjustedMs = oneHourLaterMs + movedToOneHour * 5 * 60 * 1000;
        timestamps.push(Math.floor(adjustedMs / 1000));
        movedFlags.push(true);
        movedToOneHour += 1;
        continue;
      }
      timestamps.push(Math.floor(ms / 1000));
      movedFlags.push(false);
    }
    dayOffset += 1;
  }

  const overflowCount = timestamps.filter((ts) => ts * 1000 > maxAllowedMs).length;
  return { timestamps, movedToOneHour, movedFlags, overflowCount };
}

function makeQueueId(prefix = 'q'): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Date.now()}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function cryptoRandomFloat(): number {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] / 0x100000000;
}

/**
 * Mandatory always-on Spam Shield scheduler.
 * 1) Cryptographically shuffles all (video, page) jobs.
 * 2) Separates identical pages so consecutive hits on the same Page are minimized.
 * 3) Dispatches job #1 immediately, then spreads remaining jobs randomly across the next 10 minutes.
 */
function shuffleAndScheduleJobs(
  rawJobs: RawPublishJob[],
  windowMs = SPAM_SHIELD_WINDOW_MS
): ScheduledPostJob[] {
  const shuffled = [...rawJobs];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(cryptoRandomFloat() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  // Light separation pass to avoid hitting the same Page back-to-back
  for (let i = 1; i < shuffled.length; i += 1) {
    if (shuffled[i].pageDocId !== shuffled[i - 1].pageDocId) continue;
    let swapIdx = -1;
    for (let j = i + 1; j < shuffled.length; j += 1) {
      if (shuffled[j].pageDocId !== shuffled[i - 1].pageDocId) {
        swapIdx = j;
        break;
      }
    }
    if (swapIdx !== -1) {
      [shuffled[i], shuffled[swapIdx]] = [shuffled[swapIdx], shuffled[i]];
    }
  }

  const now = Date.now();
  if (shuffled.length <= 1) {
    return shuffled.map((job) => ({
      ...job,
      id: makeQueueId('job'),
      scheduledAt: now,
      status: 'waiting' as const,
    }));
  }

  const remaining = shuffled.length - 1;
  const segWidth = windowMs / remaining;
  let prevOffset = 0;

  return shuffled.map((job, idx) => {
    if (idx === 0) {
      return {
        ...job,
        id: makeQueueId('job'),
        scheduledAt: now,
        status: 'waiting' as const,
      };
    }

    const segStart = (idx - 1) * segWidth;
    const minJitter = segStart + segWidth * 0.12;
    const maxJitter = segStart + segWidth * 0.94;
    const rawOffset = minJitter + cryptoRandomFloat() * Math.max(1, maxJitter - minJitter);
    const minGap = Math.min(2000, Math.max(250, segWidth * 0.15));
    const offset = Math.min(windowMs, Math.max(prevOffset + minGap, rawOffset));
    prevOffset = offset;

    return {
      ...job,
      id: makeQueueId('job'),
      scheduledAt: Math.round(now + offset),
      status: 'waiting' as const,
    };
  });
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatClockTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

function PostStatusLabel({ status }: { status: ReelPostStatus }) {
  if (status === 'published') {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#15803D]">
        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Published</span>
      </span>
    );
  }
  if (status === 'scheduled') {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#1D4ED8]">
        <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Scheduled</span>
      </span>
    );
  }
  if (status === 'draft') {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#B45309]">
        <Film className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Draft</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-[#B91C1C]">
      <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
      <span>Failed</span>
    </span>
  );
}

export function PostSection({
  userId,
  accounts,
  pages,
  sealedTokens,
  readyTokenHints,
  onOpenAccounts,
  onReload,
  onNotify,
}: PostSectionProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeUploadsRef = useRef(0);
  const queueRef = useRef<QueuedVideoItem[]>([]);
  const mountedRef = useRef(true);

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  const publishablePages = useMemo(
    () => pages.filter((p) => p.fbPageId && NUMERIC_ID_RE.test(p.fbPageId)),
    [pages]
  );

  const pageById = useMemo(
    () => new Map(publishablePages.map((p) => [p.id, p])),
    [publishablePages]
  );

  const [r2Status, setR2Status] = useState<R2StatusInfo | null>(null);
  const [queue, setQueue] = useState<QueuedVideoItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dropError, setDropError] = useState('');
  const [publishMode, setPublishMode] = useState<PublishMode>('PUBLISHED');
  const [batchActive, setBatchActive] = useState(false);

  // Reel schedule planner state (no zip / csv / txt on Reels)
  const [scheduleStartDate, setScheduleStartDate] = useState<string>(() => getTodayDateString());
  const [schedulePostsPerDay, setSchedulePostsPerDay] = useState<number>(3);
  const [scheduleTimeSlots, setScheduleTimeSlots] = useState<string[]>(
    () => DEFAULT_REEL_TIME_PRESETS[3]
  );

  // Always-on Spam Shield queue state & refs
  const [scheduledJobs, setScheduledJobs] = useState<ScheduledPostJob[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const scheduledJobsRef = useRef<ScheduledPostJob[]>([]);
  const dispatchTimerRef = useRef<number | null>(null);
  const batchCanceledRef = useRef(false);
  const batchRunningRef = useRef(false);

  // Keep latest maps in refs so scheduled callbacks never read stale tokens/accounts
  const accountByIdRef = useRef(accountById);
  const sealedTokensRef = useRef(sealedTokens);
  useEffect(() => {
    accountByIdRef.current = accountById;
  }, [accountById]);
  useEffect(() => {
    sealedTokensRef.current = sealedTokens;
  }, [sealedTokens]);

  // Page picker modal state
  const [pickerItemId, setPickerItemId] = useState<string | null>(null);

  // Lightbox video preview modal state
  const [previewItem, setPreviewItem] = useState<QueuedVideoItem | null>(null);

  // Persistent R2 slow Reel schedule queue state
  const [reelServerJobs, setReelServerJobs] = useState<ReelQueueJob[]>([]);
  const [reelJobsLoading, setReelJobsLoading] = useState(false);
  const [reelJobsError, setReelJobsError] = useState('');
  const [reelCronConfigured, setReelCronConfigured] = useState(true);
  const [reelPersistentKeyConfigured, setReelPersistentKeyConfigured] = useState(true);
  const [enqueuingReelSchedule, setEnqueuingReelSchedule] = useState(false);
  const [expandedReelJobId, setExpandedReelJobId] = useState<string | null>(null);
  const [busyReelJobId, setBusyReelJobId] = useState<string | null>(null);
  const reelTickInFlightRef = useRef(false);
  const pendingReelTickJobIdRef = useRef<string | null>(null);
  const reelServerJobsRef = useRef<ReelQueueJob[]>([]);
  useEffect(() => {
    reelServerJobsRef.current = reelServerJobs;
  }, [reelServerJobs]);

  // Confirmation modal for all remove/delete/cancel actions
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: 'remove_video'; itemId: string; fileName: string }
    | { kind: 'delete_history'; postId: string; pageName: string }
    | { kind: 'cancel_batch'; waitingCount: number }
    | { kind: 'clear_done'; count: number }
    | { kind: 'delete_reel_job'; jobId: string; pendingCount: number; storedVideoCount: number }
    | null
  >(null);

  // Inline token prompt (ONLY shown if a specific account triggers a token issue)
  const [tokenPromptAccountId, setTokenPromptAccountId] = useState<string | null>(null);
  const [tokenPromptMessage, setTokenPromptMessage] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [savingToken, setSavingToken] = useState(false);
  // In-memory fresh token overrides keyed by accountId (never persisted raw to storage)
  const freshTokensRef = useRef<Map<string, string>>(new Map());

  // History state
  const [history, setHistory] = useState<ReelPost[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [checkingScheduled, setCheckingScheduled] = useState(false);
  const lastScheduledCheckRef = useRef<number>(0);
  const checkedScheduledIdsRef = useRef<string>('');

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batchCanceledRef.current = true;
      if (dispatchTimerRef.current !== null) {
        window.clearTimeout(dispatchTimerRef.current);
        dispatchTimerRef.current = null;
      }
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    };
  }, []);

  const hasWaitingScheduledJobs = useMemo(
    () => scheduledJobs.some((j) => j.status === 'waiting'),
    [scheduledJobs]
  );

  const hasActiveReelServerJobs = useMemo(
    () =>
      reelServerJobs.some(
        (j) =>
          j.pendingCount > 0 &&
          (j.status === 'queued' || j.status === 'processing' || j.status === 'rate_limited')
      ),
    [reelServerJobs]
  );

  // 1-second ticker while Spam Shield OR backend slow Reel queue is counting down
  useEffect(() => {
    if (!batchActive && !hasWaitingScheduledJobs && !hasActiveReelServerJobs) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [batchActive, hasWaitingScheduledJobs, hasActiveReelServerJobs]);

  // Warn before closing tab only for in-browser Spam Shield posts (NOT for R2-queued Reels!)
  useEffect(() => {
    if (!hasWaitingScheduledJobs && !batchActive) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasWaitingScheduledJobs, batchActive]);

  const syncReelJobsToHistory = async (jobs: ReelQueueJob[]) => {
    const syncKey = `f10_reel_qsync_${userId}`;
    let seenList: string[] = [];
    try {
      const raw = window.localStorage.getItem(syncKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) seenList = parsed.filter((x) => typeof x === 'string');
      }
    } catch {
      seenList = [];
    }
    const seen = new Set(seenList);
    let addedAny = false;

    for (const job of jobs) {
      for (const it of job.items) {
        if (it.status !== 'scheduled' && it.status !== 'error') continue;
        const marker = `${job.jobId}:${it.id}:${it.status}`;
        if (seen.has(marker)) continue;
        seen.add(marker);
        addedAny = true;
        await recordReelPost(userId, {
          accountId: it.accountId,
          pageDocId: it.pageDocId,
          fbPageId: it.pageId,
          pageName: it.pageName,
          ...(it.videoId ? { videoId: it.videoId } : {}),
          caption: it.caption,
          fileName: it.fileName,
          ...(it.permalinkUrl ? { permalinkUrl: it.permalinkUrl } : {}),
          ...(it.status === 'scheduled' && it.scheduledPublishTime
            ? { scheduledPublishTime: it.scheduledPublishTime }
            : {}),
          status: it.status === 'scheduled' ? 'scheduled' : 'failed',
          ...(it.error ? { errorMessage: it.error } : {}),
        }).catch(() => {});
      }
    }

    if (addedAny) {
      try {
        window.localStorage.setItem(syncKey, JSON.stringify(Array.from(seen).slice(-250)));
      } catch {
        // Ignore quota errors
      }
      if (mountedRef.current) {
        void refreshHistoryQuietly();
      }
    }
  };

  const loadReelServerJobs = async (silent = false) => {
    if (!silent) setReelJobsLoading(true);
    try {
      const res = await fetchReelScheduleJobs();
      if (!mountedRef.current) return;
      setReelServerJobs(res.jobs);
      setReelCronConfigured(res.cronConfigured);
      setReelPersistentKeyConfigured(res.persistentKeyConfigured);
      if (!silent) setReelJobsError('');
      void syncReelJobsToHistory(res.jobs);
    } catch (err) {
      if (!mountedRef.current || silent) return;
      setReelJobsError(err instanceof Error ? err.message : 'Could not load Reel queue jobs.');
    } finally {
      if (!silent && mountedRef.current) setReelJobsLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    const loadInitial = async () => {
      setHistoryLoading(true);
      try {
        const [rows, status, reelJobsRes] = await Promise.all([
          fetchReelPosts(userId),
          fetchR2Status(),
          fetchReelScheduleJobs().catch(() => null),
        ]);
        if (active) {
          setHistory(rows);
          setR2Status(status);
          if (reelJobsRes) {
            setReelServerJobs(reelJobsRes.jobs);
            setReelCronConfigured(reelJobsRes.cronConfigured);
            setReelPersistentKeyConfigured(reelJobsRes.persistentKeyConfigured);
            void syncReelJobsToHistory(reelJobsRes.jobs);
          }
        }
      } catch {
        // Keep history empty if fetch fails
      } finally {
        if (active) setHistoryLoading(false);
      }
    };
    void loadInitial();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const isReelJobReadyToTick = (j: ReelQueueJob, now: number): boolean => {
    if (j.pendingCount <= 0) return false;
    if ((j.status === 'queued' || j.status === 'rate_limited') && j.nextAttemptAt <= now) {
      return true;
    }
    if (j.status === 'processing' && (j.processingUntil ?? 0) <= now) {
      return true;
    }
    return false;
  };

  const runReelTick = (jobId: string, options?: { force?: boolean; showBusy?: boolean }) => {
    if (reelTickInFlightRef.current && !options?.force) {
      if (options?.showBusy) pendingReelTickJobIdRef.current = jobId;
      return;
    }
    reelTickInFlightRef.current = true;
    if (options?.showBusy && mountedRef.current) setBusyReelJobId(jobId);

    const accountsForTick: Array<{ fbUserId: string; sealedToken: string }> = [];
    const targetJob = reelServerJobsRef.current.find((j) => j.jobId === jobId);
    if (targetJob && (options?.force || targetJob.status === 'needs_token')) {
      const seen = new Set<string>();
      for (const it of targetJob.items) {
        if (it.status !== 'pending' || !it.fbUserId || seen.has(it.fbUserId)) continue;
        const sealed = sealedTokensRef.current.get(it.fbUserId);
        if (sealed) {
          seen.add(it.fbUserId);
          accountsForTick.push({ fbUserId: it.fbUserId, sealedToken: sealed });
        }
      }
    }

    void tickReelScheduleJob(
      jobId,
      accountsForTick.length > 0 ? accountsForTick : undefined,
      options?.force ? { force: true } : undefined
    )
      .then((res) => {
        if (!mountedRef.current) return;
        setReelServerJobs((prev) =>
          prev.map((j) => (j.jobId === res.job.jobId ? res.job : j))
        );
        setReelJobsError('');
        void syncReelJobsToHistory([res.job]);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setReelJobsError(
          err instanceof Error
            ? err.message
            : 'Temporary error advancing Reel schedule queue. Retrying automatically…'
        );
        void loadReelServerJobs(true);
      })
      .finally(() => {
        reelTickInFlightRef.current = false;
        if (options?.showBusy && mountedRef.current) setBusyReelJobId(null);
        const queuedNext = pendingReelTickJobIdRef.current;
        if (queuedNext && mountedRef.current) {
          pendingReelTickJobIdRef.current = null;
          window.setTimeout(() => runReelTick(queuedNext, { showBusy: true }), 150);
        }
      });
  };

  // Poll & nudge active Reel queue jobs while tab is open (stable interval, no resets on state change)
  useEffect(() => {
    if (!hasActiveReelServerJobs) return;
    const step = () => {
      if (!mountedRef.current || reelTickInFlightRef.current) return;
      const now = Date.now();
      const readyJob = reelServerJobsRef.current.find((j) => isReelJobReadyToTick(j, now));
      if (readyJob) {
        runReelTick(readyJob.jobId);
      } else {
        void loadReelServerJobs(true);
      }
    };
    const initialKick = window.setTimeout(step, 500);
    const pollId = window.setInterval(step, 10_000);
    return () => {
      window.clearTimeout(initialKick);
      window.clearInterval(pollId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActiveReelServerJobs]);

  const autoResumedReelJobsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (sealedTokens.size > 0) {
      autoResumedReelJobsRef.current.clear();
    }
  }, [sealedTokens]);

  useEffect(() => {
    if (sealedTokens.size === 0 || reelTickInFlightRef.current) return;
    const candidate = reelServerJobs.find(
      (j) =>
        j.pendingCount > 0 &&
        j.status === 'needs_token' &&
        !autoResumedReelJobsRef.current.has(j.jobId)
    );
    if (!candidate) return;
    const seen = new Set<string>();
    const accountsForTick: Array<{ fbUserId: string; sealedToken: string }> = [];
    for (const it of candidate.items) {
      if (it.status !== 'pending' || !it.fbUserId || seen.has(it.fbUserId)) continue;
      const sealed = sealedTokens.get(it.fbUserId);
      if (sealed) {
        seen.add(it.fbUserId);
        accountsForTick.push({ fbUserId: it.fbUserId, sealedToken: sealed });
      }
    }
    if (accountsForTick.length === 0) return;
    autoResumedReelJobsRef.current.add(candidate.jobId);
    reelTickInFlightRef.current = true;
    void tickReelScheduleJob(candidate.jobId, accountsForTick)
      .then((res) => {
        if (!mountedRef.current) return;
        setReelServerJobs((prev) => prev.map((j) => (j.jobId === res.job.jobId ? res.job : j)));
        setReelJobsError('');
        void syncReelJobsToHistory([res.job]);
      })
      .catch(() => {
        // Silent; Resume button remains available only if token is truly invalid
      })
      .finally(() => {
        reelTickInFlightRef.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reelServerJobs, sealedTokens]);

  useEffect(() => {
    if (!previewItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewItem(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewItem]);

  const refreshHistoryQuietly = async () => {
    try {
      const rows = await fetchReelPosts(userId);
      if (mountedRef.current) setHistory(rows);
    } catch {
      // Ignore silent refresh error
    }
  };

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
      const acc = accountByIdRef.current.get(row.accountId);
      const fbUserId = acc?.fbUserId;
      if (!fbUserId || !row.videoId) continue;
      if (!seenFbUsers.has(fbUserId)) {
        seenFbUsers.add(fbUserId);
        const sealed = sealedTokensRef.current.get(fbUserId);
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
      checkedScheduledIdsRef.current === signature &&
      Date.now() - lastScheduledCheckRef.current < 60_000
    ) {
      return;
    }

    checkedScheduledIdsRef.current = signature;
    lastScheduledCheckRef.current = Date.now();
    if (force && mountedRef.current) setCheckingScheduled(true);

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

      if (patchMap.size > 0 && mountedRef.current) {
        setHistory((prev) =>
          prev.map((item) => {
            const p = patchMap.get(item.id);
            return p ? { ...item, ...p } : item;
          })
        );
        if (publishedCount > 0) {
          onNotify(
            `${publishedCount} scheduled Reel${publishedCount === 1 ? ' is' : 's are'} now Published on Facebook.`
          );
        }
      }
    } catch {
      // Best-effort status check
    } finally {
      if (force && mountedRef.current) setCheckingScheduled(false);
    }
  };

  useEffect(() => {
    if (historyLoading || accounts.length === 0) return;
    const hasScheduled = history.some((r) => r.status === 'scheduled' && Boolean(r.videoId));
    if (!hasScheduled) return;
    void syncScheduledReelStatuses(history, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history, historyLoading, accounts.length, sealedTokens]);

  const patchItem = (id: string, updater: (prev: QueuedVideoItem) => QueuedVideoItem) => {
    setQueue((prev) => {
      const next = prev.map((item) => (item.id === id ? updater(item) : item));
      queueRef.current = next;
      return next;
    });
  };

  const updateScheduledJobs = (updater: (prev: ScheduledPostJob[]) => ScheduledPostJob[]) => {
    const next = updater(scheduledJobsRef.current);
    scheduledJobsRef.current = next;
    if (mountedRef.current) setScheduledJobs(next);
  };

  const isItemLockedByShield = (itemId: string): boolean =>
    scheduledJobsRef.current.some(
      (j) => j.itemId === itemId && (j.status === 'waiting' || j.status === 'publishing')
    );

  // Pump background direct-to-R2 uploads with concurrency cap
  const pumpR2Uploads = () => {
    if (r2Status && !r2Status.configured) return;
    while (activeUploadsRef.current < MAX_CONCURRENT_R2_UPLOADS) {
      const nextItem = queueRef.current.find((item) => item.uploadState === 'queued');
      if (!nextItem) break;

      activeUploadsRef.current += 1;
      const targetId = nextItem.id;
      const targetFile = nextItem.file;

      // Optimistically mark uploading inside ref immediately to avoid double-pick
      queueRef.current = queueRef.current.map((item) =>
        item.id === targetId ? { ...item, uploadState: 'uploading', uploadError: undefined } : item
      );
      patchItem(targetId, (item) => ({
        ...item,
        uploadState: 'uploading',
        uploadError: undefined,
      }));

      void uploadVideoToR2({
        file: targetFile,
        onProgress: (progress) => {
          if (!mountedRef.current) return;
          patchItem(targetId, (item) => ({
            ...item,
            uploadPercent: progress.percent,
            uploadedBytes: progress.loaded,
          }));
        },
      })
        .then(({ objectKey }) => {
          if (!mountedRef.current) return;
          // If the user already removed this item mid-upload, clean up R2 object
          const stillExists = queueRef.current.some((item) => item.id === targetId);
          if (!stillExists) {
            void deleteR2Object(objectKey);
            return;
          }
          patchItem(targetId, (item) => ({
            ...item,
            uploadState: 'ready',
            uploadPercent: 100,
            uploadedBytes: targetFile.size,
            objectKey,
            uploadError: undefined,
          }));
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          const msg =
            err instanceof Error ? err.message : 'Cloudflare R2 upload failed.';
          patchItem(targetId, (item) => ({
            ...item,
            uploadState: 'error',
            uploadError: msg,
          }));
        })
        .finally(() => {
          activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1);
          if (mountedRef.current) {
            window.setTimeout(pumpR2Uploads, 0);
          }
        });
    }
  };

  useEffect(() => {
    if (r2Status?.configured && queue.some((item) => item.uploadState === 'queued')) {
      pumpR2Uploads();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r2Status?.configured, queue.length]);

  const enqueueFiles = (fileList: FileList | File[]) => {
    setDropError('');
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const rejected: string[] = [];
    const newItems: QueuedVideoItem[] = [];

    for (const file of files) {
      if (file.type && !file.type.startsWith('video/')) {
        rejected.push(`${file.name} (not a video)`);
        continue;
      }
      if (file.size === 0) {
        rejected.push(`${file.name} (empty file)`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        rejected.push(`${file.name} (exceeds 1 GB)`);
        continue;
      }
      newItems.push({
        id: makeQueueId(),
        file,
        previewUrl: URL.createObjectURL(file),
        caption: '',
        selectedPageIds: [],
        uploadState: r2Status && !r2Status.configured ? 'error' : 'queued',
        uploadPercent: 0,
        uploadedBytes: 0,
        uploadError:
          r2Status && !r2Status.configured
            ? `Cloudflare R2 not configured (missing: ${r2Status.missing.join(', ')}).`
            : undefined,
        isPublishing: false,
        results: [],
      });
    }

    if (rejected.length > 0) {
      setDropError(`Skipped: ${rejected.slice(0, 4).join(', ')}${rejected.length > 4 ? '...' : ''}`);
    }

    if (newItems.length > 0) {
      setQueue((prev) => {
        const next = [...prev, ...newItems];
        queueRef.current = next;
        return next;
      });
      if (!r2Status || r2Status.configured) {
        window.setTimeout(pumpR2Uploads, 0);
      }
    }
  };

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      enqueueFiles(e.target.files);
    }
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files) {
      enqueueFiles(e.dataTransfer.files);
    }
  };

  const handleRetryUpload = (itemId: string) => {
    setQueue((prev) => {
      const next = prev.map((item) =>
        item.id === itemId
          ? {
              ...item,
              uploadState: 'queued' as const,
              uploadPercent: 0,
              uploadedBytes: 0,
              uploadError: undefined,
            }
          : item
      );
      queueRef.current = next;
      return next;
    });
    window.setTimeout(pumpR2Uploads, 0);
  };

  const handleRemoveItem = (itemId: string) => {
    const target = queueRef.current.find((item) => item.id === itemId);
    if (!target || target.isPublishing || isItemLockedByShield(itemId)) return;

    URL.revokeObjectURL(target.previewUrl);
    // Clean up unpublished object from R2 so unused clips don't pile up
    const hasPublished = target.results.some((r) => r.status !== 'failed');
    if (target.objectKey && !hasPublished) {
      void deleteR2Object(target.objectKey);
    }
    setQueue((prev) => {
      const next = prev.filter((item) => item.id !== itemId);
      queueRef.current = next;
      return next;
    });
  };

  const handleApplyCaptionToAll = (caption: string) => {
    setQueue((prev) =>
      prev.map((item) => (isItemLockedByShield(item.id) ? item : { ...item, caption }))
    );
    onNotify('Caption applied to unlocked videos in the queue.');
  };

  const handleSavePagesForItem = (selectedPageIds: string[], applyToAll: boolean) => {
    if (!pickerItemId) return;
    setQueue((prev) =>
      prev.map((item) => {
        if (isItemLockedByShield(item.id)) return item;
        if (applyToAll || item.id === pickerItemId) {
          return { ...item, selectedPageIds };
        }
        return item;
      })
    );
    setPickerItemId(null);
    if (applyToAll) {
      onNotify(
        selectedPageIds.length > 0
          ? `Assigned ${selectedPageIds.length} page(s) to unlocked videos.`
          : 'Cleared page assignments for unlocked videos.'
      );
    }
  };

  const upsertItemResult = (itemId: string, result: PagePublishResult) => {
    patchItem(itemId, (prev) => {
      const filtered = prev.results.filter((r) => r.pageDocId !== result.pageDocId);
      return {
        ...prev,
        results: [...filtered, result],
      };
    });
  };

  const executeScheduledJob = async (job: ScheduledPostJob): Promise<'done' | 'failed'> => {
    const parentAccount = accountByIdRef.current.get(job.accountId);
    const parentFbUserId = parentAccount?.fbUserId;
    const storedSealed = parentFbUserId ? sealedTokensRef.current.get(parentFbUserId) : undefined;
    const freshOverride = parentAccount ? freshTokensRef.current.get(parentAccount.id) : undefined;

    try {
      const res = await publishReelFromR2Url({
        pageId: job.fbPageId,
        fbUserId: parentFbUserId,
        sealedToken: freshOverride ? undefined : storedSealed,
        ...(freshOverride ? { accessToken: freshOverride } : {}),
        objectKey: job.objectKey,
        description: job.caption,
        videoState: job.videoState,
        ...(job.videoState === 'SCHEDULED' && job.scheduledPublishTime
          ? { scheduledPublishTime: job.scheduledPublishTime }
          : {}),
      });

      if (freshOverride && res.sealedToken && parentAccount && parentFbUserId) {
        await saveSealedToken({
          userId,
          accountId: parentAccount.id,
          fbUserId: parentFbUserId,
          sealedToken: res.sealedToken,
          tokenHint: res.tokenHint ?? undefined,
        });
        await updateFbAccountStatus(userId, parentAccount.id, 'connected');
        freshTokensRef.current.delete(parentAccount.id);
        void onReload();
      }

      const status: ReelPostStatus =
        job.videoState === 'DRAFT'
          ? 'draft'
          : job.videoState === 'SCHEDULED'
          ? 'scheduled'
          : 'published';
      const resolvedPageName = res.pageName || job.pageName;

      upsertItemResult(job.itemId, {
        pageDocId: job.pageDocId,
        fbPageId: job.fbPageId,
        pageName: resolvedPageName,
        status,
        videoId: res.videoId,
        permalinkUrl: res.permalinkUrl,
      });

      updateScheduledJobs((prev) =>
        prev.map((j) =>
          j.id === job.id
            ? {
                ...j,
                pageName: resolvedPageName,
                status: 'done',
                videoId: res.videoId,
                permalinkUrl: res.permalinkUrl,
              }
            : j
        )
      );

      await recordReelPost(userId, {
        accountId: job.accountId,
        pageDocId: job.pageDocId,
        fbPageId: job.fbPageId,
        pageName: resolvedPageName,
        videoId: res.videoId,
        caption: job.caption,
        fileName: job.fileName,
        permalinkUrl: res.permalinkUrl,
        ...(status === 'scheduled' && (res.scheduledPublishTime ?? job.scheduledPublishTime)
          ? { scheduledPublishTime: res.scheduledPublishTime ?? job.scheduledPublishTime }
          : {}),
        status,
      }).catch(() => {});

      return 'done';
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Publishing failed. Please retry.';
      const isTokenIssue = err instanceof MetaTokenError && err.tokenIssue;
      if (isTokenIssue && parentAccount && mountedRef.current) {
        setTokenPromptAccountId(parentAccount.id);
        setTokenPromptMessage(`${parentAccount.name}: ${message}`);
        try {
          await updateFbAccountStatus(userId, parentAccount.id, 'token_expiring');
        } catch {
          // Keep UI responsive
        }
      }

      upsertItemResult(job.itemId, {
        pageDocId: job.pageDocId,
        fbPageId: job.fbPageId,
        pageName: job.pageName,
        status: 'failed',
        errorMessage: message,
      });

      updateScheduledJobs((prev) =>
        prev.map((j) =>
          j.id === job.id
            ? {
                ...j,
                status: 'failed',
                errorMessage: message,
              }
            : j
        )
      );

      await recordReelPost(userId, {
        accountId: job.accountId,
        pageDocId: job.pageDocId,
        fbPageId: job.fbPageId,
        pageName: job.pageName,
        caption: job.caption,
        fileName: job.fileName,
        status: 'failed',
        errorMessage: message,
      }).catch(() => {});

      return 'failed';
    }
  };

  const finishBatch = () => {
    if (dispatchTimerRef.current !== null) {
      window.clearTimeout(dispatchTimerRef.current);
      dispatchTimerRef.current = null;
    }
    batchRunningRef.current = false;
    if (!mountedRef.current) return;
    setBatchActive(false);

    const all = scheduledJobsRef.current;
    const done = all.filter((j) => j.status === 'done').length;
    const failed = all.filter((j) => j.status === 'failed').length;
    const canceled = all.filter((j) => j.status === 'canceled').length;

    // Immediately clean up temporary R2 videos once every target Page has succeeded
    const touchedItemIds = new Set(all.map((j) => j.itemId));
    for (const itemId of touchedItemIds) {
      const card = queueRef.current.find((item) => item.id === itemId);
      if (!card || !card.objectKey || card.selectedPageIds.length === 0) continue;
      const hasUnfinishedJob = all.some(
        (j) =>
          j.itemId === itemId &&
          (j.status === 'waiting' || j.status === 'publishing' || j.status === 'canceled')
      );
      if (hasUnfinishedJob) continue;
      const donePageIds = new Set(
        card.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
      );
      const allSucceeded = card.selectedPageIds.every((pid) => donePageIds.has(pid));
      if (allSucceeded) {
        const keyToDelete = card.objectKey;
        patchItem(itemId, (prev) => ({ ...prev, objectKey: undefined }));
        void deleteR2Object(keyToDelete);
      }
    }

    void refreshHistoryQuietly();

    if (canceled > 0) {
      onNotify(`Batch canceled: ${done} posted, ${failed} failed, ${canceled} stopped.`);
    } else if (failed === 0 && done > 0) {
      onNotify(`Spam Shield finished: ${done} post(s) sent safely.`);
    } else if (done > 0 && failed > 0) {
      onNotify(`Spam Shield finished: ${done} succeeded, ${failed} failed.`);
    } else if (failed > 0) {
      onNotify(`${failed} post(s) failed. Check errors on each card.`);
    }
  };

  const runNextScheduledJob = () => {
    if (!mountedRef.current || batchCanceledRef.current) {
      finishBatch();
      return;
    }

    const nextJob = scheduledJobsRef.current.find((j) => j.status === 'waiting');
    if (!nextJob) {
      finishBatch();
      return;
    }

    const delay = nextJob.scheduledAt - Date.now();
    if (delay > 150) {
      dispatchTimerRef.current = window.setTimeout(runNextScheduledJob, delay);
      return;
    }

    dispatchTimerRef.current = null;
    updateScheduledJobs((prev) =>
      prev.map((j) => (j.id === nextJob.id ? { ...j, status: 'publishing' } : j))
    );
    patchItem(nextJob.itemId, (prev) => ({ ...prev, isPublishing: true }));

    void executeScheduledJob(nextJob)
      .finally(() => {
        if (mountedRef.current) {
          patchItem(nextJob.itemId, (prev) => ({ ...prev, isPublishing: false }));
          void refreshHistoryQuietly();
          runNextScheduledJob();
        }
      });
  };

  const startSpamShieldBatch = (rawJobs: RawPublishJob[]) => {
    if (rawJobs.length === 0 || batchRunningRef.current) return;

    const scheduled = shuffleAndScheduleJobs(rawJobs, SPAM_SHIELD_WINDOW_MS);
    batchCanceledRef.current = false;
    batchRunningRef.current = true;
    setBatchActive(true);
    setNowTick(Date.now());
    updateScheduledJobs(() => scheduled);

    if (scheduled.length > 1) {
      onNotify(
        `Spam Shield scheduled ${scheduled.length} posts randomly over the next 10 minutes.`
      );
    }

    runNextScheduledJob();
  };

  const handleCancelRemaining = () => {
    batchCanceledRef.current = true;
    if (dispatchTimerRef.current !== null) {
      window.clearTimeout(dispatchTimerRef.current);
      dispatchTimerRef.current = null;
    }
    const isCurrentlyPublishing = scheduledJobsRef.current.some((j) => j.status === 'publishing');
    updateScheduledJobs((prev) =>
      prev.map((j) => (j.status === 'waiting' ? { ...j, status: 'canceled' } : j))
    );
    if (!isCurrentlyPublishing) {
      finishBatch();
    } else {
      onNotify('Stopping after the current post finishes...');
    }
  };

  const handleDismissBatchSummary = () => {
    if (batchActive) return;
    updateScheduledJobs(() => []);
  };

  const reelSchedulePlan = useMemo(
    () =>
      buildReelScheduleTimestamps({
        count: publishMode === 'SCHEDULED' ? queue.length : 0,
        startDate: scheduleStartDate,
        timeSlots: scheduleTimeSlots,
        nowMs: nowTick,
      }),
    [publishMode, queue.length, scheduleStartDate, scheduleTimeSlots, nowTick]
  );

  const plannedReelTimeById = useMemo(() => {
    const map = new Map<string, { unix: number; moved: boolean }>();
    if (publishMode !== 'SCHEDULED') return map;
    queue.forEach((item, idx) => {
      const ts = reelSchedulePlan.timestamps[idx];
      if (ts !== undefined) {
        map.set(item.id, { unix: ts, moved: Boolean(reelSchedulePlan.movedFlags[idx]) });
      }
    });
    return map;
  }, [publishMode, queue, reelSchedulePlan.timestamps, reelSchedulePlan.movedFlags]);

  const handleSchedulePostsPerDayChange = (nextCount: number) => {
    const clamped = Math.max(1, Math.min(12, nextCount));
    setSchedulePostsPerDay(clamped);
    setScheduleTimeSlots((prev) => {
      if (prev.length === clamped) return prev;
      if (prev.length > clamped) return prev.slice(0, clamped);
      const preset = DEFAULT_REEL_TIME_PRESETS[clamped] ?? [];
      const next = [...prev];
      for (let i = prev.length; i < clamped; i++) {
        next.push(preset[i] ?? '12:00');
      }
      return next;
    });
  };

  const buildJobsForItem = (
    item: QueuedVideoItem,
    onlyFailed = false,
    scheduledPublishTime?: number
  ): RawPublishJob[] => {
    if (!item.objectKey || item.uploadState !== 'ready' || item.selectedPageIds.length === 0) {
      return [];
    }
    const donePageIds = new Set(
      item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
    );
    const failedPageIds = new Set(
      item.results.filter((r) => r.status === 'failed').map((r) => r.pageDocId)
    );

    const jobs: RawPublishJob[] = [];
    for (const pid of item.selectedPageIds) {
      const pg = pageById.get(pid);
      if (!pg || !pg.fbPageId) continue;
      if (onlyFailed ? !failedPageIds.has(pg.id) : donePageIds.has(pg.id)) continue;
      jobs.push({
        itemId: item.id,
        pageDocId: pg.id,
        fbPageId: pg.fbPageId,
        pageName: pg.name,
        accountId: pg.accountId,
        objectKey: item.objectKey,
        fileName: item.file.name,
        caption: item.caption,
        videoState: publishMode,
        ...(publishMode === 'SCHEDULED' && scheduledPublishTime
          ? { scheduledPublishTime }
          : {}),
      });
    }
    return jobs;
  };

  const handlePublishSingleItem = (item: QueuedVideoItem, onlyFailed = false) => {
    if (batchRunningRef.current || enqueuingReelSchedule) return;
    const planned = plannedReelTimeById.get(item.id)?.unix;
    const jobs = buildJobsForItem(item, onlyFailed, planned);
    if (jobs.length === 0) return;
    if (publishMode === 'SCHEDULED') {
      void handleEnqueueScheduledReels(jobs);
      return;
    }
    startSpamShieldBatch(jobs);
  };

  const handleEnqueueScheduledReels = async (allJobs: RawPublishJob[]) => {
    if (allJobs.length === 0 || enqueuingReelSchedule) return;

    const accountsMap = new Map<string, string>();
    const payloadItems: Array<{
      objectKey: string;
      fileName: string;
      pageId: string;
      pageDocId: string;
      pageName: string;
      accountId: string;
      fbUserId: string;
      caption: string;
      scheduledPublishTime: number;
    }> = [];

    for (const job of allJobs) {
      const parentAccount = accountByIdRef.current.get(job.accountId);
      const fbUserId = parentAccount?.fbUserId ?? '';
      if (!fbUserId) {
        onNotify(`Reconnect account for ${job.pageName} in Accounts first.`);
        onOpenAccounts();
        return;
      }
      const sealed = sealedTokensRef.current.get(fbUserId);
      if (sealed && !accountsMap.has(fbUserId)) {
        accountsMap.set(fbUserId, sealed);
      }
      payloadItems.push({
        objectKey: job.objectKey,
        fileName: job.fileName,
        pageId: job.fbPageId,
        pageDocId: job.pageDocId,
        pageName: job.pageName,
        accountId: job.accountId,
        fbUserId,
        caption: job.caption,
        scheduledPublishTime: job.scheduledPublishTime ?? Math.floor(Date.now() / 1000) + 3600,
      });
    }

    setEnqueuingReelSchedule(true);
    setReelJobsError('');
    try {
      const res = await enqueueReelScheduleJob({
        accounts: Array.from(accountsMap.entries()).map(([fbUserId, sealedToken]) => ({
          fbUserId,
          sealedToken,
        })),
        items: payloadItems,
      });

      setReelServerJobs((prev) => [res.job, ...prev.filter((j) => j.jobId !== res.job.jobId)]);
      setReelCronConfigured(res.cronConfigured);
      setReelPersistentKeyConfigured(res.persistentKeyConfigured);
      setExpandedReelJobId(res.job.jobId);

      // Remove queued video cards from local draft list (videos are now safely stored under reel-queue-media/ in R2!)
      const queuedItemIds = new Set(allJobs.map((j) => j.itemId));
      setQueue((prev) => {
        const keep: QueuedVideoItem[] = [];
        for (const it of prev) {
          if (queuedItemIds.has(it.id)) {
            URL.revokeObjectURL(it.previewUrl);
          } else {
            keep.push(it);
          }
        }
        queueRef.current = keep;
        return keep;
      });

      onNotify(
        `Saved ${payloadItems.length} Reel target(s) to R2 storage. Starting the first Reel now...`
      );
      // Immediately start processing the first Reel inside an awaited request (essential on Vercel Serverless)
      runReelTick(res.job.jobId, { showBusy: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not queue Reels on server.';
      setReelJobsError(msg);
      onNotify(msg);
      if (err instanceof MetaTokenError && err.tokenIssue) {
        onOpenAccounts();
      }
    } finally {
      setEnqueuingReelSchedule(false);
    }
  };

  const handleResumeReelJob = async (job: ReelQueueJob) => {
    const accMap = new Map<string, string>();
    for (const it of job.items) {
      if (it.status !== 'pending') continue;
      if (it.fbUserId && !accMap.has(it.fbUserId)) {
        const sealed = sealedTokensRef.current.get(it.fbUserId);
        if (sealed) accMap.set(it.fbUserId, sealed);
      }
    }
    if (accMap.size === 0) {
      onOpenAccounts();
      return;
    }
    setBusyReelJobId(job.jobId);
    try {
      const res = await tickReelScheduleJob(
        job.jobId,
        Array.from(accMap.entries()).map(([fbUserId, sealedToken]) => ({ fbUserId, sealedToken }))
      );
      setReelServerJobs((prev) => prev.map((j) => (j.jobId === res.job.jobId ? res.job : j)));
      void syncReelJobsToHistory([res.job]);
      onNotify('Resumed background Reel queue.');
    } catch (err) {
      setReelJobsError(err instanceof Error ? err.message : 'Could not resume Reel queue.');
    } finally {
      setBusyReelJobId(null);
    }
  };

  const handlePublishAll = () => {
    if (batchRunningRef.current || enqueuingReelSchedule) return;
    if (publishMode === 'SCHEDULED' && reelSchedulePlan.overflowCount > 0) {
      onNotify(
        `${reelSchedulePlan.overflowCount} Reel(s) exceed Facebook’s 29-day scheduling limit.`
      );
      return;
    }
    const freshPlan =
      publishMode === 'SCHEDULED'
        ? buildReelScheduleTimestamps({
            count: queueRef.current.length,
            startDate: scheduleStartDate,
            timeSlots: scheduleTimeSlots,
            nowMs: Date.now(),
          })
        : null;
    if (freshPlan && freshPlan.overflowCount > 0) {
      onNotify(
        `${freshPlan.overflowCount} Reel(s) exceed Facebook’s 29-day scheduling limit.`
      );
      return;
    }

    const allJobs: RawPublishJob[] = [];
    queueRef.current.forEach((item, idx) => {
      allJobs.push(...buildJobsForItem(item, false, freshPlan?.timestamps[idx]));
    });
    if (allJobs.length === 0) return;

    // Schedule mode uses persistent R2 storage + ultra-slow multi-day backend queue
    if (publishMode === 'SCHEDULED') {
      void handleEnqueueScheduledReels(allJobs);
      return;
    }

    startSpamShieldBatch(allJobs);
  };

  const handleClearCompleted = () => {
    setQueue((prev) => {
      const keep: QueuedVideoItem[] = [];
      for (const item of prev) {
        const allDone =
          item.selectedPageIds.length > 0 &&
          item.selectedPageIds.every((pid) =>
            item.results.some((r) => r.pageDocId === pid && r.status !== 'failed')
          );
        if (allDone && !item.isPublishing && !isItemLockedByShield(item.id)) {
          URL.revokeObjectURL(item.previewUrl);
        } else {
          keep.push(item);
        }
      }
      queueRef.current = keep;
      return keep;
    });
  };

  const handleReconnectTokenSave = async () => {
    if (!tokenPromptAccountId) return;
    const clean = tokenInput.trim();
    if (clean.length < 20) return;
    setSavingToken(true);
    try {
      freshTokensRef.current.set(tokenPromptAccountId, clean);
      setTokenInput('');
      setTokenPromptAccountId(null);
      setTokenPromptMessage('');
      onNotify(
        batchActive
          ? 'Token ready. Remaining scheduled posts for this account will use it.'
          : 'Token ready for retry. Click Publish / Retry to save & sync it permanently.'
      );
    } finally {
      setSavingToken(false);
    }
  };

  const handleDeleteHistory = async (postId: string) => {
    setDeletingId(postId);
    try {
      await deleteReelPost(userId, postId);
      setHistory((prev) => prev.filter((item) => item.id !== postId));
    } finally {
      setDeletingId(null);
    }
  };

  const queueStats = useMemo(() => {
    let uploading = 0;
    let uploaded = 0;
    let failedUploads = 0;
    let readyTargets = 0;
    let completedItems = 0;
    let unassigned = 0;

    for (const item of queue) {
      if (item.uploadState === 'uploading' || item.uploadState === 'queued') {
        uploading += 1;
      } else if (item.uploadState === 'ready') {
        uploaded += 1;
      } else if (item.uploadState === 'error') {
        failedUploads += 1;
      }

      if (item.selectedPageIds.length === 0) {
        unassigned += 1;
      }

      const doneIds = new Set(
        item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
      );
      if (item.uploadState === 'ready' && item.objectKey) {
        for (const pid of item.selectedPageIds) {
          if (!doneIds.has(pid)) readyTargets += 1;
        }
      }

      if (
        item.selectedPageIds.length > 0 &&
        item.selectedPageIds.every((pid) => doneIds.has(pid))
      ) {
        completedItems += 1;
      }
    }

    return {
      total: queue.length,
      uploading,
      uploaded,
      failedUploads,
      readyTargets,
      completedItems,
      unassigned,
    };
  }, [queue]);

  const batchStats = useMemo(() => {
    const total = scheduledJobs.length;
    const done = scheduledJobs.filter((j) => j.status === 'done').length;
    const failed = scheduledJobs.filter((j) => j.status === 'failed').length;
    const canceled = scheduledJobs.filter((j) => j.status === 'canceled').length;
    const waiting = scheduledJobs.filter((j) => j.status === 'waiting');
    const publishing = scheduledJobs.find((j) => j.status === 'publishing') ?? null;
    const nextWaiting = waiting[0] ?? null;
    const settled = done + failed + canceled;
    return { total, done, failed, canceled, waitingCount: waiting.length, publishing, nextWaiting, settled };
  }, [scheduledJobs]);

  const activeJobsByItemId = useMemo(() => {
    const map = new Map<string, ScheduledPostJob[]>();
    for (const job of scheduledJobs) {
      if (job.status !== 'waiting' && job.status !== 'publishing') continue;
      const list = map.get(job.itemId);
      if (list) list.push(job);
      else map.set(job.itemId, [job]);
    }
    return map;
  }, [scheduledJobs]);

  const pickerItem = pickerItemId
    ? queue.find((item) => item.id === pickerItemId) ?? null
    : null;

  const isAnyPublishing =
    batchActive || enqueuingReelSchedule || queue.some((item) => item.isPublishing);
  const tokenPromptAccount = tokenPromptAccountId
    ? accountById.get(tokenPromptAccountId) ?? null
    : null;

  return (
    <div className="space-y-6 pb-24">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0B1220]">
              Post
            </h1>
            <span
              title="Always enabled: posts are shuffled randomly and sent 1-by-1 over 10 minutes."
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#15803D]/25 bg-[#F0FDF4] text-[11px] font-semibold text-[#15803D] whitespace-nowrap"
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Spam Shield · Always on</span>
            </span>
          </div>
          <p className="mt-1 text-sm text-[#526075]">
            Upload Reels in bulk, choose Pages, and publish 1-by-1 at random times within 10 minutes.
          </p>
        </div>

        {publishablePages.length > 0 && queue.length > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[38px] px-3.5 rounded-lg border border-[#DCE3EC] bg-white hover:bg-[#F7F9FC] text-xs font-semibold text-[#0B1220] inline-flex items-center gap-1.5 transition-colors"
            >
              <Upload className="w-3.5 h-3.5 text-[#1D4ED8]" aria-hidden="true" />
              <span>Add Videos</span>
            </button>
          </div>
        )}
      </div>

      {/* Cloudflare R2 setup reminder (only shown when env vars are missing) */}
      {r2Status && !r2Status.configured && (
        <div className="rounded-xl border border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 text-xs text-[#92400E] leading-relaxed flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <span className="font-semibold">Cloudflare R2 not configured yet.</span>{' '}
            Add <span className="font-mono">{r2Status.missing.join(', ')}</span> in your server / Vercel environment variables to enable bulk video uploads.
          </div>
        </div>
      )}

      {/* Empty state if user has no synced pages */}
      {publishablePages.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#CBD5E1] bg-white px-6 py-16 text-center">
          <div className="w-11 h-11 rounded-full bg-[#EEF3F8] flex items-center justify-center mx-auto text-[#1D4ED8]">
            <Link2 className="w-5 h-5" aria-hidden="true" />
          </div>
          <h2 className="mt-4 font-display text-lg font-bold text-[#0B1220]">
            Connect a Facebook account first
          </h2>
          <p className="mt-1.5 text-sm text-[#64748B] max-w-md mx-auto">
            Sync at least one Facebook Page with a valid numeric Page ID in Accounts before uploading Reels.
          </p>
          <button
            type="button"
            onClick={onOpenAccounts}
            className="mt-5 min-h-[42px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-sm font-semibold text-white transition-colors"
          >
            Go to Accounts
          </button>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Bulk Upload Dropzone */}
          <label
            htmlFor="bulk-reel-input"
            onDragOver={(e) => {
              e.preventDefault();
              if (!dragOver) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
            className={`block rounded-xl border border-dashed transition-colors cursor-pointer ${
              dragOver
                ? 'border-[#1D4ED8] bg-[#EFF6FF]'
                : 'border-[#CBD5E1] bg-white hover:border-[#1D4ED8] hover:bg-[#F8FAFC]'
            } ${queue.length > 0 ? 'px-5 py-5' : 'px-6 py-12'}`}
          >
            <input
              ref={fileInputRef}
              id="bulk-reel-input"
              type="file"
              multiple
              accept="video/mp4,video/quicktime,video/*"
              onChange={handleFileInput}
              className="sr-only"
            />
            <div
              className={`flex ${
                queue.length > 0
                  ? 'flex-row items-center justify-between gap-4'
                  : 'flex-col items-center text-center gap-2.5'
              }`}
            >
              <div
                className={`flex items-center ${
                  queue.length > 0 ? 'gap-3' : 'flex-col gap-2.5'
                }`}
              >
                <div
                  className={`${
                    queue.length > 0 ? 'w-9 h-9' : 'w-11 h-11'
                  } rounded-lg bg-[#EFF6FF] text-[#1D4ED8] flex items-center justify-center shrink-0`}
                >
                  <Upload
                    className={queue.length > 0 ? 'w-4 h-4' : 'w-5 h-5'}
                    aria-hidden="true"
                  />
                </div>
                <div>
                  <p className="text-sm font-semibold text-[#0B1220]">
                    {queue.length > 0
                      ? 'Drop more videos or click to add to queue'
                      : 'Upload videos in bulk'}
                  </p>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Select multiple MP4 or MOV files · direct Cloudflare R2 upload up to 1 GB each
                  </p>
                </div>
              </div>
              {queue.length > 0 && (
                <span className="text-xs font-medium text-[#1D4ED8] shrink-0 hidden sm:inline">
                  Browse files
                </span>
              )}
            </div>
          </label>

          {dropError && (
            <div className="rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#B91C1C]">
              {dropError}
            </div>
          )}

          {/* Inline token reconnect prompt (shown ONLY when Meta reports a token error) */}
          {tokenPromptAccount && (
            <div className="rounded-xl border border-[#F59E0B]/40 bg-[#FFFBEB] p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#92400E]">
                    Token reconnect required — {tokenPromptAccount.name}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#92400E]/90">
                    {tokenPromptMessage}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setTokenPromptAccountId(null);
                    setTokenInput('');
                  }}
                  aria-label="Dismiss token prompt"
                  className="text-[#92400E]/70 hover:text-[#92400E]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <input
                    type={showToken ? 'text' : 'password'}
                    autoComplete="off"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="Paste fresh EAA... token"
                    className="w-full min-h-[40px] rounded-lg border border-[#DCE3EC] bg-white pl-3 pr-10 text-xs font-mono text-[#0B1220] focus:border-[#1D4ED8] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? 'Hide token' : 'Show token'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center text-[#64748B]"
                  >
                    {showToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
                <button
                  type="button"
                  disabled={savingToken || tokenInput.trim().length < 20}
                  onClick={() => void handleReconnectTokenSave()}
                  className="min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-xs font-semibold text-white whitespace-nowrap shrink-0"
                >
                  Use Token for Retry
                </button>
              </div>
            </div>
          )}

          {/* Always-on Spam Shield Queue Banner */}
          {batchStats.total > 0 && (
            <div
              className={`rounded-xl border p-4 space-y-2.5 ${
                batchActive
                  ? 'border-[#1D4ED8]/30 bg-[#EFF6FF]/65'
                  : batchStats.failed > 0
                  ? 'border-[#F59E0B]/35 bg-[#FFFBEB]'
                  : batchStats.canceled > 0
                  ? 'border-[#CBD5E1] bg-[#F8FAFC]'
                  : 'border-[#15803D]/25 bg-[#F0FDF4]'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <ShieldCheck
                      className={`w-4 h-4 shrink-0 ${
                        batchActive
                          ? 'text-[#1D4ED8]'
                          : batchStats.failed > 0
                          ? 'text-[#B45309]'
                          : batchStats.canceled > 0
                          ? 'text-[#526075]'
                          : 'text-[#15803D]'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold text-[#0B1220]">
                      {batchActive
                        ? 'Spam Shield Queue Active'
                        : batchStats.canceled > 0
                        ? 'Spam Shield Batch Canceled'
                        : 'Spam Shield Batch Complete'}
                    </span>
                    <span className="text-xs font-mono text-[#526075] tabular-nums">
                      {batchStats.done} / {batchStats.total} posted
                      {batchStats.failed > 0 ? ` · ${batchStats.failed} failed` : ''}
                      {batchStats.canceled > 0 ? ` · ${batchStats.canceled} stopped` : ''}
                    </span>
                  </div>

                  {batchActive ? (
                    <p className="text-xs text-[#334155]">
                      {batchStats.publishing ? (
                        <span className="inline-flex items-center gap-1.5 font-medium text-[#1D4ED8]">
                          <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                          <span>Posting to {batchStats.publishing.pageName}...</span>
                        </span>
                      ) : batchStats.nextWaiting ? (
                        <span className="inline-flex flex-wrap items-center gap-x-1.5">
                          <span>Next:</span>
                          <span className="font-semibold text-[#0B1220]">
                            {batchStats.nextWaiting.pageName}
                          </span>
                          <span className="font-mono text-[#1D4ED8] font-medium tabular-nums">
                            in {formatCountdown(batchStats.nextWaiting.scheduledAt - nowTick)}
                          </span>
                          <span className="text-[#64748B] font-mono tabular-nums">
                            ({formatClockTime(batchStats.nextWaiting.scheduledAt)})
                          </span>
                        </span>
                      ) : (
                        <span>Finishing up...</span>
                      )}
                      <span className="block sm:inline sm:ml-2 text-[#64748B]">
                        Keep this tab open until all scheduled posts finish.
                      </span>
                    </p>
                  ) : (
                    <p className="text-xs text-[#526075]">
                      Posts were shuffled and dispatched 1-by-1. Spam Shield remains always on for every future publish.
                    </p>
                  )}
                </div>

                {batchActive && batchStats.waitingCount > 0 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setPendingConfirm({
                        kind: 'cancel_batch',
                        waitingCount: batchStats.waitingCount,
                      })
                    }
                    className="min-h-[34px] px-3 rounded-lg border border-[#B91C1C]/30 bg-white hover:bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] transition-colors shrink-0 whitespace-nowrap"
                  >
                    Cancel remaining ({batchStats.waitingCount})
                  </button>
                ) : !batchActive ? (
                  <button
                    type="button"
                    onClick={handleDismissBatchSummary}
                    className="text-xs font-medium text-[#526075] hover:text-[#0B1220] shrink-0"
                  >
                    Dismiss
                  </button>
                ) : null}
              </div>

              <div className="h-1.5 w-full rounded-full bg-white/80 overflow-hidden border border-[#0B1220]/5">
                <div
                  className={`h-full transition-all duration-300 ${
                    batchActive ? 'bg-[#1D4ED8]' : batchStats.failed > 0 ? 'bg-[#F59E0B]' : 'bg-[#15803D]'
                  }`}
                  style={{
                    width: `${Math.min(100, Math.round((batchStats.settled / batchStats.total) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Reel Schedule Planner (shown only when Schedule mode is selected; no ZIP/CSV/TXT) */}
          {publishMode === 'SCHEDULED' && (
            <div className="rounded-xl border border-[#BFDBFE] bg-white p-4 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[#0B1220] inline-flex items-center gap-1.5">
                    <CalendarClock className="w-4 h-4 text-[#1D4ED8]" aria-hidden="true" />
                    <span>Reel Schedule Planner</span>
                  </h3>
                  <p className="text-xs text-[#64748B] mt-0.5">
                    Videos stay safely in R2 storage (even 1–2+ days) and schedule very slowly: 1 Reel at a time with 3–15 min spacing &amp; auto-retries on rate limits.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isAnyPublishing}
                  onClick={() =>
                    setScheduleTimeSlots(DEFAULT_REEL_TIME_PRESETS[schedulePostsPerDay] ?? ['10:00'])
                  }
                  className="min-h-[32px] px-3 rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] hover:bg-[#EEF3F8] text-xs font-medium text-[#334155] disabled:opacity-50"
                >
                  Auto-spread times
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label htmlFor="reel-sched-start" className="block text-xs font-medium text-[#334155] mb-1">
                    Start date
                  </label>
                  <input
                    id="reel-sched-start"
                    type="date"
                    disabled={isAnyPublishing}
                    min={getTodayDateString()}
                    value={scheduleStartDate}
                    onChange={(e) => setScheduleStartDate(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-xs font-mono text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="reel-posts-per-day" className="block text-xs font-medium text-[#334155] mb-1">
                    Reels per day
                  </label>
                  <CustomSelect
                    id="reel-posts-per-day"
                    value={String(schedulePostsPerDay)}
                    disabled={isAnyPublishing}
                    onChange={(val) => handleSchedulePostsPerDayChange(Number(val))}
                    options={Array.from({ length: 12 }, (_, i) => ({
                      value: String(i + 1),
                      label: `${i + 1} ${i === 0 ? 'Reel' : 'Reels'} / day`,
                    }))}
                  />
                </div>
                <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#FAFBFD] border border-[#E2E8F0] px-3 py-2 text-xs text-[#526075]">
                  <span>
                    Span:{' '}
                    <strong className="font-mono text-[#0B1220]">
                      {queue.length > 0
                        ? `${Math.max(1, Math.ceil(queue.length / schedulePostsPerDay))} day(s)`
                        : '—'}
                    </strong>
                  </span>
                  {reelSchedulePlan.timestamps.length > 0 && (
                    <span className="font-mono text-[11px] text-[#334155]">
                      {formatScheduleSlot(reelSchedulePlan.timestamps[0])} →{' '}
                      {formatScheduleSlot(
                        reelSchedulePlan.timestamps[reelSchedulePlan.timestamps.length - 1]
                      )}
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
                {scheduleTimeSlots.map((slot, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 py-1.5 flex items-center justify-between gap-2"
                  >
                    <span className="text-[11px] font-mono text-[#64748B]">#{idx + 1}</span>
                    <input
                      type="time"
                      disabled={isAnyPublishing}
                      aria-label={`Reel schedule time slot ${idx + 1}`}
                      value={slot}
                      onChange={(e) =>
                        setScheduleTimeSlots((prev) =>
                          prev.map((s, i) => (i === idx ? e.target.value : s))
                        )
                      }
                      className="min-w-0 flex-1 bg-transparent text-xs font-mono font-semibold text-[#0B1220] text-right focus:outline-none disabled:opacity-60"
                    />
                  </div>
                ))}
              </div>

              {reelSchedulePlan.movedToOneHour > 0 && (
                <div className="rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] px-3 py-2 text-xs text-[#1E3A8A] flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {reelSchedulePlan.movedToOneHour} Reel(s) were in the past or under 10 minutes away, so they were set to <strong>1 hour from now</strong>
                    {reelSchedulePlan.movedToOneHour > 1 ? ' (spaced 5 min apart).' : '.'}
                  </span>
                </div>
              )}

              {reelSchedulePlan.overflowCount > 0 && (
                <div className="rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C] flex items-center gap-2">
                  <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {reelSchedulePlan.overflowCount} Reel(s) exceed Facebook’s 29-day API scheduling limit. Increase Reels per day or remove some videos.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Post Queue List */}
          {queue.length > 0 && (
            <div className="space-y-3">
              {queue.map((item, idx) => {
                const selectedPages = item.selectedPageIds
                  .map((pid) => pageById.get(pid))
                  .filter((pg): pg is FbPage => Boolean(pg));

                const itemActiveJobs = activeJobsByItemId.get(item.id) ?? [];
                const itemLocked = item.isPublishing || itemActiveJobs.length > 0;
                const doneIds = new Set(
                  item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
                );
                const failedResults = item.results.filter((r) => r.status === 'failed');
                const allSelectedDone =
                  selectedPages.length > 0 &&
                  selectedPages.every((pg) => doneIds.has(pg.id));

                const pageButtonLabel =
                  selectedPages.length === 0
                    ? 'Select Page'
                    : selectedPages.length === 1
                    ? selectedPages[0].name
                    : `${selectedPages[0].name} + ${selectedPages.length - 1} more`;

                return (
                  <article
                    key={item.id}
                    className={`rounded-xl border bg-white overflow-hidden transition-colors ${
                      allSelectedDone
                        ? 'border-[#15803D]/30'
                        : item.uploadState === 'error'
                        ? 'border-[#B91C1C]/30'
                        : 'border-[#E2E8F0]'
                    }`}
                  >
                    <div className="flex items-stretch">
                      {/* Full-height edge-to-edge Reel preview */}
                      <button
                        type="button"
                        onClick={() => setPreviewItem(item)}
                        title="Preview video"
                        className="group relative w-[114px] min-[360px]:w-[128px] sm:w-[148px] shrink-0 bg-[#0B1220] border-r border-[#E2E8F0] overflow-hidden focus:outline-none focus:ring-2 focus:ring-inset focus:ring-[#1D4ED8]"
                      >
                        <video
                          src={item.previewUrl}
                          muted
                          playsInline
                          preload="metadata"
                          className="absolute inset-0 w-full h-full object-cover"
                        />
                        <span className="absolute inset-0 bg-gradient-to-t from-[#0B1220]/35 via-[#0B1220]/10 to-[#0B1220]/20 group-hover:bg-[#0B1220]/35 transition-colors flex items-center justify-center">
                          <span className="w-9 h-9 rounded-full bg-white/90 text-[#0B1220] flex items-center justify-center shadow-md group-hover:scale-105 transition-transform">
                            <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
                          </span>
                        </span>
                        <span className="absolute top-2 left-2 text-[10px] font-mono font-semibold text-white bg-[#0B1220]/65 backdrop-blur-[2px] px-1.5 py-0.5 rounded-md">
                          #{idx + 1}
                        </span>
                        <span className="absolute bottom-2 left-2 right-2 flex items-center justify-between text-[10px] font-medium text-white/95 drop-shadow-xs pointer-events-none">
                          <span className="font-mono tabular-nums bg-[#0B1220]/55 backdrop-blur-[2px] px-1.5 py-0.5 rounded">
                            {formatFileSize(item.file.size)}
                          </span>
                        </span>
                      </button>

                      {/* Right Content */}
                      <div className="min-w-0 flex-1 p-3 sm:p-4 flex flex-col gap-2.5">
                        {/* Header line */}
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="min-w-0">
                            <p className="text-[13px] sm:text-sm font-semibold text-[#0B1220] truncate leading-snug">
                              {item.file.name}
                            </p>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                              {item.uploadState === 'queued' && (
                                <span className="text-[#64748B]">Waiting to upload...</span>
                              )}
                              {item.uploadState === 'uploading' && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] tabular-nums">
                                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                  <span>Uploading {item.uploadPercent}%</span>
                                </span>
                              )}
                              {item.uploadState === 'ready' && !allSelectedDone && itemActiveJobs.length === 0 && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  <span>Uploaded</span>
                                </span>
                              )}
                              {itemActiveJobs.length > 0 && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] tabular-nums">
                                  <Clock className="w-3 h-3" aria-hidden="true" />
                                  <span>{itemActiveJobs.length} scheduled</span>
                                </span>
                              )}
                              {allSelectedDone && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  <span>
                                    {publishMode === 'DRAFT'
                                      ? 'Saved as draft'
                                      : publishMode === 'SCHEDULED'
                                      ? 'Scheduled on Facebook'
                                      : 'Published'}{' '}
                                    ({doneIds.size}/{selectedPages.length})
                                  </span>
                                </span>
                              )}
                              {publishMode === 'SCHEDULED' &&
                                !allSelectedDone &&
                                plannedReelTimeById.has(item.id) && (
                                  <span className="inline-flex items-center gap-1 font-mono font-medium text-[#1D4ED8]">
                                    <CalendarClock className="w-3 h-3" aria-hidden="true" />
                                    <span>
                                      {formatScheduleSlot(plannedReelTimeById.get(item.id)!.unix)}
                                      {plannedReelTimeById.get(item.id)!.moved ? ' (+1 hr)' : ''}
                                    </span>
                                  </span>
                                )}
                              {item.uploadState === 'error' && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#B91C1C]">
                                  <XCircle className="w-3 h-3" aria-hidden="true" />
                                  <span>Upload failed</span>
                                </span>
                              )}
                            </div>
                          </div>

                          <button
                            type="button"
                            disabled={itemLocked}
                            onClick={() =>
                              setPendingConfirm({
                                kind: 'remove_video',
                                itemId: item.id,
                                fileName: item.file.name,
                              })
                            }
                            aria-label={`Remove ${item.file.name}`}
                            className="w-7 h-7 -mr-1 -mt-0.5 rounded-lg inline-flex items-center justify-center text-[#94A3B8] hover:text-[#B91C1C] hover:bg-[#FEF2F2] transition-colors shrink-0 disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>
                        </div>

                        {/* Caption input */}
                        <div className="flex-1 flex flex-col">
                          <textarea
                            rows={2}
                            maxLength={2200}
                            value={item.caption}
                            disabled={itemLocked}
                            onChange={(e) =>
                              patchItem(item.id, (prev) => ({
                                ...prev,
                                caption: e.target.value,
                              }))
                            }
                            placeholder="Write Reel caption & hashtags..."
                            className="w-full rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 py-2 text-[13px] sm:text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none resize-none min-h-[68px] sm:min-h-[76px] leading-snug disabled:opacity-60"
                          />
                          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[#64748B]">
                            <span className="font-mono tabular-nums">
                              {item.caption.length} / 2200
                            </span>
                            {queue.length > 1 && item.caption.trim().length > 0 && !batchActive && (
                              <button
                                type="button"
                                onClick={() => handleApplyCaptionToAll(item.caption)}
                                className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] hover:underline shrink-0"
                              >
                                <Copy className="w-3 h-3" aria-hidden="true" />
                                <span className="hidden sm:inline">Copy caption to all</span>
                                <span className="sm:hidden">Copy all</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Page Selection button pinned to bottom */}
                        <div className="mt-auto">
                          <button
                            type="button"
                            disabled={itemLocked}
                            onClick={() => setPickerItemId(item.id)}
                            className={`w-full sm:w-auto min-h-[36px] px-3 rounded-lg border text-xs font-medium inline-flex items-center justify-between sm:justify-start gap-2 transition-colors max-w-full disabled:opacity-60 ${
                              selectedPages.length > 0
                                ? 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#0B1220] hover:bg-[#DBEAFE]/60'
                                : 'border-[#CBD5E1] bg-white text-[#526075] hover:border-[#1D4ED8] hover:text-[#0B1220]'
                            }`}
                          >
                            <span className="min-w-0 inline-flex items-center gap-2">
                              {selectedPages.length === 1 ? (
                                <PageAvatar
                                  name={selectedPages[0].name}
                                  pictureUrl={selectedPages[0].pictureUrl}
                                  size="sm"
                                  className="!w-5 !h-5 !text-[9px]"
                                />
                              ) : selectedPages.length > 1 ? (
                                <span
                                  className="w-2 h-2 rounded-full bg-[#15803D] shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Layers className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                              )}
                              <span className="truncate">{pageButtonLabel}</span>
                            </span>
                            <ChevronDown className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Full-width bottom strip for upload progress, errors, scheduled jobs & results */}
                    {(item.uploadState === 'uploading' ||
                      item.uploadState === 'error' ||
                      itemActiveJobs.length > 0 ||
                      item.results.length > 0) && (
                      <div className="border-t border-[#E2E8F0] bg-[#FAFBFD] px-3 py-2.5 sm:px-4 space-y-2">
                        {item.uploadState === 'uploading' && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px] text-[#1D4ED8] font-medium tabular-nums">
                              <span>Uploading to Cloudflare R2...</span>
                              <span>
                                {item.uploadPercent}% ({formatFileSize(item.uploadedBytes)})
                              </span>
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-[#E2E8F0] overflow-hidden">
                              <div
                                className="h-full bg-[#1D4ED8] transition-all duration-150"
                                style={{ width: `${Math.max(3, item.uploadPercent)}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {item.uploadState === 'error' && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#B91C1C]/20 bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]">
                            <span className="min-w-0 truncate">{item.uploadError}</span>
                            <button
                              type="button"
                              onClick={() => handleRetryUpload(item.id)}
                              className="inline-flex items-center gap-1 font-semibold hover:underline shrink-0"
                            >
                              <RotateCcw className="w-3 h-3" aria-hidden="true" />
                              <span>Retry</span>
                            </button>
                          </div>
                        )}

                        {/* Active Spam Shield scheduled countdown lines */}
                        {itemActiveJobs.length > 0 && (
                          <div className="space-y-1.5">
                            {itemActiveJobs.map((job) => (
                              <div
                                key={job.id}
                                className="rounded-lg px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 bg-[#EFF6FF] text-[#1E3A8A] border border-[#1D4ED8]/20"
                              >
                                <div className="min-w-0 inline-flex items-center gap-1.5">
                                  {job.status === 'publishing' ? (
                                    <Loader2 className="w-3 h-3 animate-spin shrink-0 text-[#1D4ED8]" aria-hidden="true" />
                                  ) : (
                                    <Clock className="w-3 h-3 shrink-0 text-[#1D4ED8]" aria-hidden="true" />
                                  )}
                                  <span className="font-semibold truncate">{job.pageName}</span>
                                </div>
                                <span className="font-mono text-[11px] tabular-nums shrink-0">
                                  {job.status === 'publishing'
                                    ? 'Publishing now...'
                                    : `Scheduled · ${formatCountdown(job.scheduledAt - nowTick)} (${formatClockTime(job.scheduledAt)})`}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Per-page publish result lines */}
                        {item.results.length > 0 && (
                          <div className="space-y-1.5">
                            {item.results.map((res) => (
                              <div
                                key={res.pageDocId}
                                className={`rounded-lg px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 ${
                                  res.status === 'failed'
                                    ? 'bg-[#FEF2F2] text-[#B91C1C] border border-[#B91C1C]/20'
                                    : res.status === 'draft'
                                    ? 'bg-[#FFFBEB] text-[#92400E] border border-[#F59E0B]/25'
                                    : 'bg-[#F0FDF4] text-[#166534] border border-[#15803D]/20'
                                }`}
                              >
                                <div className="min-w-0">
                                  <span className="font-semibold">{res.pageName}</span>
                                  {res.status === 'failed' && res.errorMessage ? (
                                    <span className="ml-1.5 opacity-90">— {res.errorMessage}</span>
                                  ) : (
                                    <span className="ml-1.5 font-mono text-[11px] opacity-85">
                                      {res.status === 'draft' ? 'Draft' : 'Published'}
                                      {res.videoId ? ` · ID ${res.videoId}` : ''}
                                    </span>
                                  )}
                                </div>
                                {res.permalinkUrl && res.permalinkUrl.startsWith('https://') && (
                                  <a
                                    href={res.permalinkUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 font-semibold hover:underline shrink-0"
                                  >
                                    <span>View</span>
                                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {failedResults.length > 0 && !itemLocked && !batchActive && (
                          <div className="flex justify-end pt-0.5">
                            <button
                              type="button"
                              onClick={() => handlePublishSingleItem(item, true)}
                              className="min-h-[34px] px-3 rounded-lg border border-[#B91C1C]/30 bg-white hover:bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] inline-flex items-center gap-1.5 transition-colors shrink-0"
                            >
                              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Retry failed</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Backend Reel Schedule Queue (persisted in R2, slow 1-by-1 multi-day safe) */}
      {(reelServerJobs.length > 0 || publishMode === 'SCHEDULED' || reelJobsError) && (
        <section className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-bold text-[#0B1220] inline-flex items-center gap-1.5">
                <CloudUpload className="w-4 h-4 text-[#1D4ED8]" aria-hidden="true" />
                <span>Backend Reel Queue</span>
              </h2>
              <p className="text-xs text-[#64748B] mt-0.5">
                Stored safely in R2 until Facebook confirms every schedule (1 Reel every 3–15 min; auto-waits hours on rate limits), then deleted automatically.
              </p>
            </div>
            <button
              type="button"
              disabled={reelJobsLoading}
              onClick={() => void loadReelServerJobs(false)}
              className="min-h-[34px] px-3 rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] hover:bg-[#EEF3F8] text-xs font-medium text-[#334155] inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${reelJobsLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>

          {!reelPersistentKeyConfigured && (
            <div className="mx-4 mt-3 rounded-lg border border-[#D97706]/45 bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E]">
              <strong>Action required on Vercel:</strong> Set <code className="font-mono font-semibold">TOKEN_ENCRYPTION_KEY</code> in your server environment variables and redeploy. Without it, serverless instances cannot decrypt queued Reel tokens and jobs will stall in queue.
            </div>
          )}

          {!reelCronConfigured && reelServerJobs.some((j) => j.pendingCount > 0) && (
            <div className="mx-4 mt-3 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] px-3.5 py-2 text-xs text-[#1E3A8A]">
              Auto-scheduling runs while the Node server is up or this tab stays open. On Vercel Serverless, set <code className="font-mono">CRON_SECRET</code> and ping <code className="font-mono">/api/cron/reel-queue</code> every 2–5 min so videos drain 24/7 with your browser closed.
            </div>
          )}

          {reelJobsError && (
            <div className="mx-4 mt-3 rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3.5 py-2 text-xs text-[#B91C1C]">
              {reelJobsError}
            </div>
          )}

          {reelServerJobs.length === 0 ? (
            <div className="px-5 py-8 text-center">
              <p className="text-xs font-medium text-[#334155]">No queued Reel batches yet</p>
              <p className="mt-1 text-xs text-[#64748B]">
                Upload videos above, switch to Schedule mode, and click Schedule Posts to queue them safely in R2 storage.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[#E2E8F0]">
              {reelServerJobs.map((job) => {
                const isExpanded = expandedReelJobId === job.jobId;
                const pct =
                  job.totalCount > 0
                    ? Math.round(((job.scheduledCount + job.errorCount) / job.totalCount) * 100)
                    : 0;
                const isWaitingNext =
                  (job.status === 'queued' || job.status === 'rate_limited') &&
                  job.nextAttemptAt > nowTick;
                const isFinished =
                  job.status === 'completed' || job.status === 'completed_with_errors';
                const pagesSummary =
                  job.pageNames.length <= 2
                    ? job.pageNames.join(', ')
                    : `${job.pageNames[0]} + ${job.pageNames.length - 1} pages`;

                return (
                  <div key={job.jobId} className="p-4 sm:px-5 space-y-2.5">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-[#0B1220] truncate">
                            {pagesSummary || 'Reel Schedule Batch'}
                          </span>
                          <span
                            className={`text-[11px] font-medium inline-flex items-center gap-1 ${
                              job.status === 'completed'
                                ? 'text-[#15803D]'
                                : job.status === 'rate_limited' || job.status === 'needs_token'
                                ? 'text-[#B45309]'
                                : job.status === 'completed_with_errors'
                                ? 'text-[#B91C1C]'
                                : 'text-[#1D4ED8]'
                            }`}
                          >
                            {job.status === 'processing' && (
                              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                            )}
                            {job.status === 'queued' && (
                              <Clock className="w-3 h-3" aria-hidden="true" />
                            )}
                            {job.status === 'completed' && (
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                            )}
                            {(job.status === 'rate_limited' || job.status === 'needs_token') && (
                              <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                            )}
                            {job.status === 'completed_with_errors' && (
                              <XCircle className="w-3 h-3" aria-hidden="true" />
                            )}
                            <span>
                              {job.status === 'processing'
                                ? (job.processingUntil ?? 0) > nowTick
                                  ? 'Uploading Reel to Facebook...'
                                  : 'Stalled run detected · retrying...'
                                : job.status === 'queued'
                                ? isWaitingNext
                                  ? `Slow queue · next Reel in ${formatRelativeWait(job.nextAttemptAt, nowTick)}`
                                  : 'Starting next Reel...'
                                : job.status === 'rate_limited'
                                ? isWaitingNext
                                  ? `Rate-limit pause · retrying in ${formatRelativeWait(job.nextAttemptAt, nowTick)}`
                                  : 'Retrying slowly...'
                                : job.status === 'needs_token'
                                ? 'Needs token refresh'
                                : job.status === 'completed'
                                ? 'Completed · storage cleaned'
                                : 'Finished with errors'}
                            </span>
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] font-mono text-[#64748B] tabular-nums">
                          {job.scheduledCount}/{job.totalCount} scheduled
                          {job.pendingCount > 0 ? ` · ${job.pendingCount} pending` : ''}
                          {job.storedVideoCount > 0 ? ` · ${job.storedVideoCount} video(s) in R2` : ''}
                          {job.errorCount > 0 ? ` · ${job.errorCount} failed` : ''}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {job.status === 'needs_token' && (
                          <button
                            type="button"
                            disabled={busyReelJobId === job.jobId}
                            onClick={() => void handleResumeReelJob(job)}
                            className="min-h-[32px] px-3 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" aria-hidden="true" />
                            <span>Resume</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setExpandedReelJobId(isExpanded ? null : job.jobId)}
                          className="min-h-[32px] px-2.5 rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] hover:bg-[#EEF3F8] text-xs font-medium text-[#334155] inline-flex items-center gap-1"
                        >
                          <span>Details</span>
                          <ChevronDown
                            className={`w-3.5 h-3.5 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          disabled={busyReelJobId === job.jobId}
                          aria-label={isFinished ? 'Remove job log' : 'Cancel Reel queue'}
                          onClick={() =>
                            setPendingConfirm({
                              kind: 'delete_reel_job',
                              jobId: job.jobId,
                              pendingCount: job.pendingCount,
                              storedVideoCount: job.storedVideoCount,
                            })
                          }
                          className="min-h-[32px] w-8 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#FEF2F2] hover:border-[#B91C1C]/30 hover:text-[#B91C1C] text-[#64748B] inline-flex items-center justify-center disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="h-1.5 rounded-full bg-[#EEF3F8] overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          job.status === 'completed'
                            ? 'bg-[#15803D]'
                            : job.status === 'rate_limited' || job.status === 'needs_token'
                            ? 'bg-[#D97706]'
                            : job.status === 'completed_with_errors'
                            ? 'bg-[#B91C1C]'
                            : 'bg-[#1D4ED8]'
                        }`}
                        style={{ width: `${Math.max(isFinished ? 100 : 4, pct)}%` }}
                      />
                    </div>

                    {job.rateLimitMessage && (
                      <p className="text-[11px] text-[#92400E] bg-[#FFFBEB] border border-[#F59E0B]/25 rounded-md px-2.5 py-1.5">
                        {job.rateLimitMessage}
                      </p>
                    )}

                    {isExpanded && (
                      <div className="pt-2 space-y-1.5 max-h-[280px] overflow-y-auto pr-1">
                        {job.items.map((it, idx) => (
                          <div
                            key={it.id}
                            className="rounded-lg border border-[#E2E8F0] bg-[#FAFBFD] px-3 py-2 flex items-center justify-between gap-3 text-[11px]"
                          >
                            <div className="min-w-0">
                              <p className="font-medium text-[#0B1220] truncate">
                                #{idx + 1} · {it.fileName} → <span className="text-[#334155]">{it.pageName}</span>
                              </p>
                              <p className="font-mono text-[#64748B] truncate">
                                {formatScheduleSlot(it.scheduledPublishTime)}
                                {it.adjustedFrom ? ' (moved to +1 hr)' : ''}
                                {it.attempts > 0 ? ` · tries: ${it.attempts}` : ''}
                              </p>
                              {it.error && (
                                <p className="text-[#B45309] truncate mt-0.5">{it.error}</p>
                              )}
                            </div>
                            <span
                              className={`shrink-0 font-semibold ${
                                it.status === 'scheduled'
                                  ? 'text-[#15803D]'
                                  : it.status === 'error'
                                  ? 'text-[#B91C1C]'
                                  : 'text-[#1D4ED8]'
                              }`}
                            >
                              {it.status === 'scheduled'
                                ? 'Scheduled'
                                : it.status === 'error'
                                ? 'Failed'
                                : 'Queued'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Recent Posts History */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-[#0B1220]">
              Recent Posts
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Latest published Reels, scheduled posts (with publish time), drafts, and errors.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {history.some((h) => h.status === 'scheduled' && Boolean(h.videoId)) && (
              <button
                type="button"
                disabled={checkingScheduled}
                onClick={() => void syncScheduledReelStatuses(history, true)}
                className="min-h-[30px] px-2.5 rounded-md border border-[#E2E8F0] bg-white hover:bg-[#F7F9FC] text-[11px] font-medium text-[#0B1220] inline-flex items-center gap-1 disabled:opacity-50"
              >
                {checkingScheduled ? (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="w-3 h-3" aria-hidden="true" />
                )}
                <span>Check status</span>
              </button>
            )}
            <span className="text-xs font-mono text-[#64748B] tabular-nums">
              {history.length}
            </span>
          </div>
        </div>

        {historyLoading ? (
          <div className="p-5 space-y-2.5">
            {Array.from({ length: 3 }).map((_, idx) => (
              <div key={idx} className="h-12 rounded-lg bg-[#F7F9FC] animate-pulse" />
            ))}
          </div>
        ) : history.length === 0 ? (
          <div className="px-5 py-12 text-center">
            <p className="text-sm font-medium text-[#0B1220]">No posts yet</p>
            <p className="mt-1 text-xs text-[#64748B]">
              Upload videos above and publish to see results here.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-[#E2E8F0]">
            {history.map((item) => {
              const displayTime =
                item.status === 'scheduled' && item.scheduledPublishTime
                  ? `Scheduled: ${formatScheduleSlot(item.scheduledPublishTime)}`
                  : item.status === 'published' && item.scheduledPublishTime
                  ? `Published: ${formatScheduleSlot(item.scheduledPublishTime)}`
                  : formatTimestamp(item.createdAt);
              return (
                <li
                  key={item.id}
                  className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="text-xs font-semibold text-[#0B1220] truncate">
                        {item.pageName}
                      </span>
                      <span
                        className={`text-[11px] tabular-nums ${
                          item.status === 'scheduled' && item.scheduledPublishTime
                            ? 'text-[#1D4ED8] font-medium'
                            : 'text-[#64748B]'
                        }`}
                      >
                        {displayTime}
                        {item.fileName ? ` · ${item.fileName}` : ''}
                      </span>
                    </div>
                  {item.caption && (
                    <p className="text-xs text-[#526075] line-clamp-1">{item.caption}</p>
                  )}
                  {item.errorMessage && (
                    <p className="text-[11px] text-[#B91C1C] line-clamp-1">
                      {item.errorMessage}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  <PostStatusLabel status={item.status} />
                  {item.permalinkUrl && item.permalinkUrl.startsWith('https://') && (
                    <a
                      href={item.permalinkUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1D4ED8] hover:underline whitespace-nowrap"
                    >
                      <span>Open</span>
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </a>
                  )}
                  <button
                    type="button"
                    disabled={deletingId === item.id}
                    onClick={() =>
                      setPendingConfirm({
                        kind: 'delete_history',
                        postId: item.id,
                        pageName: item.pageName,
                      })
                    }
                    aria-label={`Delete log for ${item.pageName}`}
                    className="text-[#94A3B8] hover:text-[#B91C1C] transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Sticky Final Publish Bar */}
      {queue.length > 0 && (
        <div className="fixed bottom-4 left-4 right-4 z-30 flex justify-center pointer-events-none">
          <div className="pointer-events-auto w-full max-w-5xl rounded-xl border border-[#DCE3EC] bg-white/95 backdrop-blur-md shadow-[0_12px_36px_rgba(11,18,32,0.12)] px-4 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-[#526075] flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className="font-semibold text-[#0B1220] tabular-nums">
                {queueStats.total} video{queueStats.total === 1 ? '' : 's'}
              </span>
              {queueStats.uploading > 0 && (
                <span className="inline-flex items-center gap-1 text-[#1D4ED8] font-medium">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  <span>{queueStats.uploading} uploading</span>
                </span>
              )}
              {queueStats.uploading === 0 && (
                <span className="tabular-nums">{queueStats.uploaded} uploaded</span>
              )}
              {queueStats.unassigned > 0 && (
                <span className="text-[#B45309] font-medium">
                  · {queueStats.unassigned} need Page
                </span>
              )}
              <span className="inline-flex items-center gap-1 text-[#15803D] font-medium">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{publishMode === 'SCHEDULED' ? 'Slow R2 queue' : '10m random'}</span>
              </span>
              {queueStats.completedItems > 0 && (
                <button
                  type="button"
                  disabled={isAnyPublishing}
                  onClick={() =>
                    setPendingConfirm({
                      kind: 'clear_done',
                      count: queueStats.completedItems,
                    })
                  }
                  className="text-[#1D4ED8] font-medium hover:underline disabled:opacity-50"
                >
                  Clear done ({queueStats.completedItems})
                </button>
              )}
            </div>

            <div className="flex items-center gap-2.5 ml-auto">
              {/* Publish / Draft / Schedule segmented toggle */}
              <div className="inline-flex rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] p-0.5">
                {(['PUBLISHED', 'DRAFT', 'SCHEDULED'] as PublishMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={isAnyPublishing}
                    onClick={() => setPublishMode(mode)}
                    className={`min-h-[34px] px-2.5 sm:px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                      publishMode === mode
                        ? 'bg-white text-[#0B1220] shadow-xs'
                        : 'text-[#64748B] hover:text-[#0B1220]'
                    }`}
                  >
                    {mode === 'PUBLISHED'
                      ? 'Publish'
                      : mode === 'DRAFT'
                      ? 'Draft'
                      : 'Schedule'}
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={
                  isAnyPublishing ||
                  queueStats.readyTargets === 0 ||
                  (publishMode === 'SCHEDULED' && reelSchedulePlan.overflowCount > 0)
                }
                onClick={handlePublishAll}
                className="min-h-[40px] px-4 sm:px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
              >
                {enqueuingReelSchedule ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Saving to R2 queue...</span>
                  </>
                ) : batchActive ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span className="tabular-nums">
                      Shield Running ({batchStats.done}/{batchStats.total})
                    </span>
                  </>
                ) : (
                  <>
                    {publishMode === 'SCHEDULED' ? (
                      <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {publishMode === 'DRAFT'
                        ? 'Save'
                        : publishMode === 'SCHEDULED'
                        ? 'Queue'
                        : 'Publish'}
                      {queueStats.readyTargets > 0 ? ` ${queueStats.readyTargets}` : ''}{' '}
                      {queueStats.readyTargets === 1 ? 'Post' : 'Posts'}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Searchable Multi-Page Picker Modal */}
      <PagePickerModal
        open={Boolean(pickerItem)}
        title="Select target Facebook Pages"
        subtitle={pickerItem?.file.name}
        pages={publishablePages}
        accountById={accountById}
        readyTokenHints={readyTokenHints}
        sealedTokens={sealedTokens}
        initialSelectedIds={pickerItem?.selectedPageIds ?? []}
        showApplyToAll={false}
        onClose={() => setPickerItemId(null)}
        onSave={handleSavePagesForItem}
      />

      {/* Video Preview Lightbox */}
      {previewItem &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/75 backdrop-blur-xs"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setPreviewItem(null);
            }}
            role="dialog"
            aria-modal="true"
            aria-label={`Preview ${previewItem.file.name}`}
          >
            <div className="relative w-full max-w-sm rounded-xl overflow-hidden bg-[#0B1220] shadow-2xl border border-white/10">
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                aria-label="Close video preview"
                className="absolute top-3 right-3 z-10 w-8 h-8 rounded-full bg-[#0B1220]/70 text-white hover:bg-[#0B1220] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
              <video
                src={previewItem.previewUrl}
                controls
                autoPlay
                playsInline
                className="w-full max-h-[75vh] object-contain bg-black"
              />
              <div className="px-4 py-3 text-xs text-white/90 truncate border-t border-white/10">
                {previewItem.file.name}
              </div>
            </div>
          </div>,
          document.body
        )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={
          pendingConfirm?.kind === 'remove_video'
            ? 'Remove video from queue?'
            : pendingConfirm?.kind === 'delete_history'
            ? 'Delete post log?'
            : pendingConfirm?.kind === 'cancel_batch'
            ? 'Cancel remaining posts?'
            : pendingConfirm?.kind === 'clear_done'
            ? 'Clear completed videos?'
            : pendingConfirm?.kind === 'delete_reel_job'
            ? pendingConfirm.pendingCount > 0
              ? 'Cancel background Reel queue?'
              : 'Remove completed job log?'
            : 'Confirm'
        }
        description={
          pendingConfirm?.kind === 'remove_video'
            ? `"${pendingConfirm.fileName}" will be removed from the queue. If it has not been published yet, its temporary upload will also be deleted.`
            : pendingConfirm?.kind === 'delete_history'
            ? `This removes the log entry for "${pendingConfirm.pageName}" from Recent Posts. It does not delete the Reel from Facebook.`
            : pendingConfirm?.kind === 'cancel_batch'
            ? `${pendingConfirm.waitingCount} waiting post(s) in this batch will be stopped. Spam Shield remains always on for future publishes.`
            : pendingConfirm?.kind === 'clear_done'
            ? `Remove ${pendingConfirm.count} completed video card(s) from your current queue?`
            : pendingConfirm?.kind === 'delete_reel_job'
            ? pendingConfirm.pendingCount > 0
              ? `Cancel ${pendingConfirm.pendingCount} pending Reel(s) and immediately delete ${pendingConfirm.storedVideoCount} stored video file(s) from R2? Reels already scheduled on Facebook stay intact.`
              : 'Remove this finished queue record? Reels already scheduled on Facebook are unaffected.'
            : ''
        }
        confirmLabel={
          pendingConfirm?.kind === 'remove_video'
            ? 'Remove video'
            : pendingConfirm?.kind === 'delete_history'
            ? 'Delete log'
            : pendingConfirm?.kind === 'cancel_batch'
            ? 'Cancel remaining'
            : pendingConfirm?.kind === 'delete_reel_job'
            ? pendingConfirm.pendingCount > 0
              ? 'Cancel & clean'
              : 'Remove log'
            : 'Clear done'
        }
        tone={pendingConfirm?.kind === 'cancel_batch' ? 'warning' : 'danger'}
        busy={
          pendingConfirm?.kind === 'delete_history'
            ? deletingId === pendingConfirm.postId
            : pendingConfirm?.kind === 'delete_reel_job'
            ? busyReelJobId === pendingConfirm.jobId
            : false
        }
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          if (!pendingConfirm) return;
          const target = pendingConfirm;
          if (target.kind === 'remove_video') {
            handleRemoveItem(target.itemId);
            setPendingConfirm(null);
          } else if (target.kind === 'delete_history') {
            void handleDeleteHistory(target.postId).finally(() => setPendingConfirm(null));
          } else if (target.kind === 'cancel_batch') {
            handleCancelRemaining();
            setPendingConfirm(null);
          } else if (target.kind === 'clear_done') {
            handleClearCompleted();
            setPendingConfirm(null);
          } else if (target.kind === 'delete_reel_job') {
            setBusyReelJobId(target.jobId);
            void deleteReelScheduleJob(target.jobId)
              .then(() => {
                setReelServerJobs((prev) => prev.filter((j) => j.jobId !== target.jobId));
                onNotify('Reel queue canceled and stored videos cleaned from R2.');
              })
              .catch((err) => {
                setReelJobsError(
                  err instanceof Error ? err.message : 'Could not cancel Reel queue.'
                );
              })
              .finally(() => {
                setBusyReelJobId(null);
                setPendingConfirm(null);
              });
          }
        }}
      />
    </div>
  );
}
