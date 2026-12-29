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
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Layers,
  Link2,
  Loader2,
  Play,
  RotateCcw,
  Send,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { PagePickerModal } from './PagePickerModal';
import {
  deleteR2Object,
  deleteReelPost,
  fetchR2Status,
  fetchReelPosts,
  MetaTokenError,
  publishReelFromR2Url,
  recordReelPost,
  saveSealedToken,
  updateFbAccountStatus,
  uploadVideoToR2,
  type FbAccount,
  type FbPage,
  type R2StatusInfo,
  type ReelPost,
  type ReelPostStatus,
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

type PublishMode = 'PUBLISHED' | 'DRAFT';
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

const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB direct Cloudflare R2 limit
const NUMERIC_ID_RE = /^\d{5,32}$/;
const MAX_CONCURRENT_R2_UPLOADS = 2;

function makeQueueId(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return `q_${Date.now()}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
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
  const [publishingAll, setPublishingAll] = useState(false);

  // Page picker modal state
  const [pickerItemId, setPickerItemId] = useState<string | null>(null);

  // Lightbox video preview modal state
  const [previewItem, setPreviewItem] = useState<QueuedVideoItem | null>(null);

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

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    };
  }, []);

  useEffect(() => {
    let active = true;
    const loadInitial = async () => {
      setHistoryLoading(true);
      try {
        const [rows, status] = await Promise.all([
          fetchReelPosts(userId),
          fetchR2Status(),
        ]);
        if (active) {
          setHistory(rows);
          setR2Status(status);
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
  }, [userId]);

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

  const patchItem = (id: string, updater: (prev: QueuedVideoItem) => QueuedVideoItem) => {
    setQueue((prev) => prev.map((item) => (item.id === id ? updater(item) : item)));
  };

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
    if (!target || target.isPublishing) return;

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
      prev.map((item) => ({
        ...item,
        caption,
      }))
    );
    onNotify('Caption applied to all videos in the queue.');
  };

  const handleSavePagesForItem = (selectedPageIds: string[], applyToAll: boolean) => {
    if (!pickerItemId) return;
    setQueue((prev) =>
      prev.map((item) => {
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
          ? `Assigned ${selectedPageIds.length} page(s) to all videos.`
          : 'Cleared page assignments for all videos.'
      );
    }
  };

  const publishSingleItem = async (
    item: QueuedVideoItem,
    onlyFailed = false
  ): Promise<{ succeeded: number; failed: number }> => {
    if (!item.objectKey || item.uploadState !== 'ready' || item.selectedPageIds.length === 0) {
      return { succeeded: 0, failed: 0 };
    }

    const donePageIds = new Set(
      item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
    );
    const failedPageIds = new Set(
      item.results.filter((r) => r.status === 'failed').map((r) => r.pageDocId)
    );

    const targetPages = item.selectedPageIds
      .map((pid) => pageById.get(pid))
      .filter((pg): pg is FbPage => Boolean(pg && pg.fbPageId))
      .filter((pg) => {
        if (onlyFailed) return failedPageIds.has(pg.id);
        return !donePageIds.has(pg.id);
      });

    if (targetPages.length === 0) {
      return { succeeded: 0, failed: 0 };
    }

    patchItem(item.id, (prev) => ({ ...prev, isPublishing: true }));

    let succeeded = 0;
    let failed = 0;
    const nextResultsMap = new Map<string, PagePublishResult>(
      item.results.map((r) => [r.pageDocId, r])
    );

    for (const targetPage of targetPages) {
      const parentAccount = accountById.get(targetPage.accountId);
      const parentFbUserId = parentAccount?.fbUserId;
      const storedSealed = parentFbUserId ? sealedTokens.get(parentFbUserId) : undefined;
      const freshOverride = parentAccount ? freshTokensRef.current.get(parentAccount.id) : undefined;

      try {
        const res = await publishReelFromR2Url({
          pageId: targetPage.fbPageId as string,
          fbUserId: parentFbUserId,
          sealedToken: freshOverride ? undefined : storedSealed,
          ...(freshOverride ? { accessToken: freshOverride } : {}),
          objectKey: item.objectKey,
          description: item.caption,
          videoState: publishMode,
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

        const status: ReelPostStatus = publishMode === 'DRAFT' ? 'draft' : 'published';
        nextResultsMap.set(targetPage.id, {
          pageDocId: targetPage.id,
          fbPageId: targetPage.fbPageId as string,
          pageName: res.pageName || targetPage.name,
          status,
          videoId: res.videoId,
          permalinkUrl: res.permalinkUrl,
        });
        succeeded += 1;

        await recordReelPost(userId, {
          accountId: targetPage.accountId,
          pageDocId: targetPage.id,
          fbPageId: targetPage.fbPageId as string,
          pageName: res.pageName || targetPage.name,
          videoId: res.videoId,
          caption: item.caption,
          fileName: item.file.name,
          permalinkUrl: res.permalinkUrl,
          status,
        }).catch(() => {});
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Publishing failed. Please retry.';
        const isTokenIssue = err instanceof MetaTokenError && err.tokenIssue;
        if (isTokenIssue && parentAccount) {
          setTokenPromptAccountId(parentAccount.id);
          setTokenPromptMessage(
            `${parentAccount.name}: ${message}`
          );
          try {
            await updateFbAccountStatus(userId, parentAccount.id, 'token_expiring');
          } catch {
            // Keep UI responsive
          }
        }

        nextResultsMap.set(targetPage.id, {
          pageDocId: targetPage.id,
          fbPageId: targetPage.fbPageId as string,
          pageName: targetPage.name,
          status: 'failed',
          errorMessage: message,
        });
        failed += 1;

        await recordReelPost(userId, {
          accountId: targetPage.accountId,
          pageDocId: targetPage.id,
          fbPageId: targetPage.fbPageId as string,
          pageName: targetPage.name,
          caption: item.caption,
          fileName: item.file.name,
          status: 'failed',
          errorMessage: message,
        }).catch(() => {});
      }

      patchItem(item.id, (prev) => ({
        ...prev,
        results: Array.from(nextResultsMap.values()),
      }));
    }

    patchItem(item.id, (prev) => ({
      ...prev,
      isPublishing: false,
      results: Array.from(nextResultsMap.values()),
    }));

    return { succeeded, failed };
  };

  const handlePublishAll = async () => {
    const candidates = queueRef.current.filter((item) => {
      if (item.uploadState !== 'ready' || !item.objectKey || item.isPublishing) return false;
      if (item.selectedPageIds.length === 0) return false;
      const doneIds = new Set(
        item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
      );
      return item.selectedPageIds.some((pid) => !doneIds.has(pid));
    });

    if (candidates.length === 0) return;

    setPublishingAll(true);
    let totalSuccess = 0;
    let totalFailed = 0;

    try {
      for (const item of candidates) {
        const res = await publishSingleItem(item, false);
        totalSuccess += res.succeeded;
        totalFailed += res.failed;
      }
      await refreshHistoryQuietly();
      if (totalFailed === 0 && totalSuccess > 0) {
        onNotify(
          publishMode === 'DRAFT'
            ? `Saved ${totalSuccess} Reel draft(s) to Facebook.`
            : `Published ${totalSuccess} Reel(s) to Facebook.`
        );
      } else if (totalSuccess > 0 && totalFailed > 0) {
        onNotify(`Finished: ${totalSuccess} succeeded, ${totalFailed} failed.`);
      } else if (totalFailed > 0) {
        onNotify(`${totalFailed} post(s) failed. Check errors on each card.`);
      }
    } finally {
      setPublishingAll(false);
    }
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
        if (allDone && !item.isPublishing) {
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
      onNotify('Token ready for retry. Click Publish / Retry to save & sync it permanently.');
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

  const pickerItem = pickerItemId
    ? queue.find((item) => item.id === pickerItemId) ?? null
    : null;

  const isAnyPublishing = publishingAll || queue.some((item) => item.isPublishing);
  const tokenPromptAccount = tokenPromptAccountId
    ? accountById.get(tokenPromptAccountId) ?? null
    : null;

  return (
    <div className="space-y-6 pb-24">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0B1220]">
            Post
          </h1>
          <p className="mt-1 text-sm text-[#526075]">
            Upload Reels in bulk, write captions, choose target Pages, and publish in one pass.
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

          {/* Post Queue List */}
          {queue.length > 0 && (
            <div className="space-y-3">
              {queue.map((item, idx) => {
                const selectedPages = item.selectedPageIds
                  .map((pid) => pageById.get(pid))
                  .filter((pg): pg is FbPage => Boolean(pg));

                const doneIds = new Set(
                  item.results.filter((r) => r.status !== 'failed').map((r) => r.pageDocId)
                );
                const failedResults = item.results.filter((r) => r.status === 'failed');
                const allSelectedDone =
                  selectedPages.length > 0 &&
                  selectedPages.every((pg) => doneIds.has(pg.id));
                const canPublishSingle =
                  item.uploadState === 'ready' &&
                  Boolean(item.objectKey) &&
                  selectedPages.length > 0 &&
                  !allSelectedDone &&
                  !item.isPublishing &&
                  !publishingAll;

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
                    <div className="p-4 sm:p-5 flex gap-4">
                      {/* Left 9:16 Video Thumbnail */}
                      <button
                        type="button"
                        onClick={() => setPreviewItem(item)}
                        title="Preview video"
                        className="group relative w-[76px] sm:w-[88px] aspect-[9/16] rounded-lg bg-[#0B1220] overflow-hidden shrink-0 border border-[#E2E8F0] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]"
                      >
                        <video
                          src={item.previewUrl}
                          muted
                          playsInline
                          preload="metadata"
                          className="w-full h-full object-cover"
                        />
                        <span className="absolute inset-0 bg-[#0B1220]/25 group-hover:bg-[#0B1220]/40 transition-colors flex items-center justify-center">
                          <span className="w-8 h-8 rounded-full bg-white/90 text-[#0B1220] flex items-center justify-center shadow-sm">
                            <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
                          </span>
                        </span>
                        <span className="absolute top-1.5 left-1.5 text-[10px] font-mono font-semibold text-white bg-[#0B1220]/70 px-1.5 py-0.5 rounded">
                          #{idx + 1}
                        </span>
                      </button>

                      {/* Right Content */}
                      <div className="min-w-0 flex-1 flex flex-col gap-3">
                        {/* Header line */}
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-[#0B1220] truncate">
                              {item.file.name}
                            </p>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
                              <span className="font-mono text-[#64748B] tabular-nums">
                                {formatFileSize(item.file.size)}
                              </span>
                              {item.uploadState === 'queued' && (
                                <span className="text-[#64748B]">Waiting to upload...</span>
                              )}
                              {item.uploadState === 'uploading' && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#1D4ED8]">
                                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                  <span>
                                    Uploading {item.uploadPercent}% ({formatFileSize(item.uploadedBytes)})
                                  </span>
                                </span>
                              )}
                              {item.uploadState === 'ready' && !allSelectedDone && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  <span>Uploaded</span>
                                </span>
                              )}
                              {allSelectedDone && (
                                <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  <span>
                                    {publishMode === 'DRAFT' ? 'Saved as draft' : 'Published'} ({doneIds.size}/{selectedPages.length})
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
                            disabled={item.isPublishing}
                            onClick={() => handleRemoveItem(item.id)}
                            aria-label={`Remove ${item.file.name}`}
                            className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#94A3B8] hover:text-[#B91C1C] hover:bg-[#FEF2F2] transition-colors shrink-0 disabled:opacity-40"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>

                        {/* Thin upload progress bar while uploading */}
                        {item.uploadState === 'uploading' && (
                          <div className="h-1.5 w-full rounded-full bg-[#E2E8F0] overflow-hidden">
                            <div
                              className="h-full bg-[#1D4ED8] transition-all duration-150"
                              style={{ width: `${Math.max(3, item.uploadPercent)}%` }}
                            />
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

                        {/* Caption input */}
                        <div>
                          <textarea
                            rows={2}
                            maxLength={2200}
                            value={item.caption}
                            disabled={item.isPublishing}
                            onChange={(e) =>
                              patchItem(item.id, (prev) => ({
                                ...prev,
                                caption: e.target.value,
                              }))
                            }
                            placeholder="Write Reel caption & hashtags..."
                            className="w-full rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 py-2 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none resize-y min-h-[62px] disabled:opacity-60"
                          />
                          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[#64748B]">
                            <span className="font-mono tabular-nums">
                              {item.caption.length} / 2200
                            </span>
                            {queue.length > 1 && item.caption.trim().length > 0 && (
                              <button
                                type="button"
                                onClick={() => handleApplyCaptionToAll(item.caption)}
                                className="inline-flex items-center gap-1 font-medium text-[#1D4ED8] hover:underline"
                              >
                                <Copy className="w-3 h-3" aria-hidden="true" />
                                <span>Copy caption to all</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Page Selection button directly under caption + per-card Publish action */}
                        <div className="pt-2 border-t border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2.5">
                          <button
                            type="button"
                            disabled={item.isPublishing}
                            onClick={() => setPickerItemId(item.id)}
                            className={`min-h-[38px] px-3.5 rounded-lg border text-xs font-medium inline-flex items-center gap-2 transition-colors max-w-full disabled:opacity-60 ${
                              selectedPages.length > 0
                                ? 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#0B1220] hover:bg-[#DBEAFE]/60'
                                : 'border-[#CBD5E1] bg-white text-[#526075] hover:border-[#1D4ED8] hover:text-[#0B1220]'
                            }`}
                          >
                            {selectedPages.length > 0 ? (
                              <span
                                className="w-2 h-2 rounded-full bg-[#15803D] shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <Layers className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                            )}
                            <span className="truncate">{pageButtonLabel}</span>
                            <ChevronDown className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                          </button>

                          <div className="flex items-center gap-2 shrink-0">
                            {failedResults.length > 0 && !item.isPublishing && (
                              <button
                                type="button"
                                onClick={async () => {
                                  await publishSingleItem(item, true);
                                  await refreshHistoryQuietly();
                                }}
                                className="min-h-[38px] px-3 rounded-lg border border-[#B91C1C]/30 bg-white hover:bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] inline-flex items-center gap-1.5 transition-colors"
                              >
                                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Retry failed</span>
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={!canPublishSingle}
                              onClick={async () => {
                                const res = await publishSingleItem(item, false);
                                await refreshHistoryQuietly();
                                if (res.succeeded > 0 && res.failed === 0) {
                                  onNotify(
                                    publishMode === 'DRAFT'
                                      ? `Saved ${res.succeeded} draft(s) for ${item.file.name}.`
                                      : `Published ${item.file.name} to ${res.succeeded} Page(s).`
                                  );
                                }
                              }}
                              className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                item.isPublishing
                                  ? 'bg-[#1D4ED8] text-white opacity-80'
                                  : canPublishSingle
                                  ? 'bg-[#0B1220] hover:bg-[#1D4ED8] text-white'
                                  : 'bg-[#F1F5F9] text-[#94A3B8] cursor-not-allowed'
                              }`}
                            >
                              {item.isPublishing ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                  <span>Publishing...</span>
                                </>
                              ) : allSelectedDone ? (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D]" aria-hidden="true" />
                                  <span>Done</span>
                                </>
                              ) : (
                                <>
                                  <Send className="w-3 h-3" aria-hidden="true" />
                                  <span>
                                    {publishMode === 'DRAFT' ? 'Save Draft' : 'Publish'}
                                  </span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        {/* Per-page publish result lines */}
                        {item.results.length > 0 && (
                          <div className="space-y-1.5 pt-1">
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
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Recent Posts History */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-[#0B1220]">
              Recent Posts
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Latest published Reels, drafts, and errors for this workspace.
            </p>
          </div>
          <span className="text-xs font-mono text-[#64748B] tabular-nums">
            {history.length}
          </span>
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
            {history.map((item) => (
              <li
                key={item.id}
                className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-xs font-semibold text-[#0B1220] truncate">
                      {item.pageName}
                    </span>
                    <span className="text-[11px] text-[#64748B] tabular-nums">
                      {formatTimestamp(item.createdAt)}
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
                    onClick={() => void handleDeleteHistory(item.id)}
                    aria-label={`Delete log for ${item.pageName}`}
                    className="text-[#94A3B8] hover:text-[#B91C1C] transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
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
              {queueStats.completedItems > 0 && (
                <button
                  type="button"
                  disabled={isAnyPublishing}
                  onClick={handleClearCompleted}
                  className="text-[#1D4ED8] font-medium hover:underline disabled:opacity-50"
                >
                  Clear done ({queueStats.completedItems})
                </button>
              )}
            </div>

            <div className="flex items-center gap-2.5 ml-auto">
              {/* Publish / Draft segmented toggle */}
              <div className="inline-flex rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] p-0.5">
                {(['PUBLISHED', 'DRAFT'] as PublishMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={isAnyPublishing}
                    onClick={() => setPublishMode(mode)}
                    className={`min-h-[34px] px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                      publishMode === mode
                        ? 'bg-white text-[#0B1220] shadow-xs'
                        : 'text-[#64748B] hover:text-[#0B1220]'
                    }`}
                  >
                    {mode === 'PUBLISHED' ? 'Publish' : 'Draft'}
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={isAnyPublishing || queueStats.readyTargets === 0}
                onClick={() => void handlePublishAll()}
                className="min-h-[40px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
              >
                {publishingAll ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Publishing...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {publishMode === 'DRAFT' ? 'Save' : 'Publish'}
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
        showApplyToAll={queue.length > 1}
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
    </div>
  );
}
