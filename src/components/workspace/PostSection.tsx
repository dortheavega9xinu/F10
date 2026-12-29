import {
  useState,
  useEffect,
  useMemo,
  useRef,
  type FormEvent,
  type ChangeEvent,
} from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Link2,
  Loader2,
  Send,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { CustomSelect, type SelectDotTone } from '../ui/CustomSelect';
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

type UploadStage = 'idle' | 'starting' | 'uploading' | 'publishing';
type PublishMode = 'PUBLISHED' | 'DRAFT';

const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB direct Cloudflare R2 limit
const NUMERIC_ID_RE = /^\d{5,32}$/;

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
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

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  const publishablePages = useMemo(
    () =>
      pages.filter(
        (p) => typeof p.fbPageId === 'string' && NUMERIC_ID_RE.test(p.fbPageId.trim())
      ),
    [pages]
  );

  const [selectedPageDocId, setSelectedPageDocId] = useState<string>(
    () => publishablePages[0]?.id ?? ''
  );
  const [accessToken, setAccessToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [overrideToken, setOverrideToken] = useState(false);
  const [caption, setCaption] = useState('');
  const [publishMode, setPublishMode] = useState<PublishMode>('DRAFT');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const [stage, setStage] = useState<UploadStage>('idle');
  const [uploadProgress, setUploadProgress] = useState<{
    loaded: number;
    total: number;
    percent: number;
  } | null>(null);
  const [r2Status, setR2Status] = useState<R2StatusInfo | null>(null);
  const [formError, setFormError] = useState('');
  const [lastResult, setLastResult] = useState<{
    videoId: string;
    pageName: string;
    videoState: PublishMode;
    permalinkUrl: string | null;
  } | null>(null);

  const [history, setHistory] = useState<ReelPost[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const isBusy = stage !== 'idle';

  const selectedPage = useMemo(
    () => publishablePages.find((p) => p.id === selectedPageDocId) ?? null,
    [publishablePages, selectedPageDocId]
  );
  const selectedAccount = selectedPage
    ? accountById.get(selectedPage.accountId) ?? null
    : null;
  const selectedFbUserId = selectedAccount?.fbUserId;
  const cachedTokenHint = selectedFbUserId
    ? readyTokenHints.get(selectedFbUserId) ?? null
    : null;
  const hasStoredSealedToken = Boolean(
    selectedFbUserId && sealedTokens.has(selectedFbUserId)
  );
  const displayTokenHint = cachedTokenHint ?? selectedAccount?.tokenHint ?? '••••';
  const hasUsableToken = Boolean(cachedTokenHint || hasStoredSealedToken);
  const needsTokenInput = !hasUsableToken || overrideToken;

  // Keep selected page synced if pages load or update
  useEffect(() => {
    if (
      publishablePages.length > 0 &&
      !publishablePages.some((p) => p.id === selectedPageDocId)
    ) {
      setSelectedPageDocId(publishablePages[0].id);
    }
  }, [publishablePages, selectedPageDocId]);

  // Manage local object URL for video preview cleanly
  useEffect(() => {
    if (!selectedFile) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [selectedFile]);

  // Load recent test upload history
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
        // Keep history empty if fetch fails; user can still test upload
      } finally {
        if (active) setHistoryLoading(false);
      }
    };
    void loadInitial();
    return () => {
      active = false;
    };
  }, [userId]);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setFormError('');
    setLastResult(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (file.type && !file.type.startsWith('video/')) {
      setFormError('Please select a video file (.mp4 or .mov).');
      e.target.value = '';
      return;
    }
    if (file.size === 0) {
      setFormError('Selected file is empty.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFormError('File exceeds the 1 GB Cloudflare R2 limit. Pick a smaller MP4 or MOV file.');
      e.target.value = '';
      return;
    }
    setSelectedFile(file);
  };

  const handleClearFile = () => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const refreshHistoryQuietly = async () => {
    try {
      const rows = await fetchReelPosts(userId);
      setHistory(rows);
    } catch {
      // Ignore refresh errors
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError('');
    setLastResult(null);

    const targetPage = publishablePages.find((p) => p.id === selectedPageDocId);
    if (!targetPage || !targetPage.fbPageId) {
      setFormError('Select a synced Facebook Page with a valid Page ID.');
      return;
    }

    const parentAccount = accountById.get(targetPage.accountId);
    const parentFbUserId = parentAccount?.fbUserId;
    const storedSealed = parentFbUserId ? sealedTokens.get(parentFbUserId) : undefined;
    const hasAccountToken = Boolean(
      parentFbUserId && (readyTokenHints.has(parentFbUserId) || storedSealed)
    );
    const cleanToken = needsTokenInput ? accessToken.trim() : '';
    if ((!hasAccountToken || overrideToken) && cleanToken.length < 20) {
      setFormError('Paste a valid Meta access token with pages_manage_posts permission.');
      return;
    }

    if (!selectedFile) {
      setFormError('Choose an MP4 or MOV video file to upload.');
      return;
    }

    if (r2Status && !r2Status.configured) {
      setFormError(
        `Cloudflare R2 is not configured yet. Missing environment variables: ${r2Status.missing.join(', ')}.`
      );
      return;
    }

    let uploadedObjectKey: string | null = null;
    let currentVideoId: string | undefined;
    let currentStep: UploadStage = 'uploading';

    try {
      // Step 1 & 2: Presign + direct browser-to-Cloudflare R2 upload (0 bytes through Vercel/Node)
      currentStep = 'uploading';
      setStage('uploading');
      setUploadProgress({
        loaded: 0,
        total: selectedFile.size,
        percent: 0,
      });
      const r2Result = await uploadVideoToR2({
        file: selectedFile,
        onProgress: (progress) => setUploadProgress(progress),
      });
      uploadedObjectKey = r2Result.objectKey;

      // Step 3: Instruct Meta to pull video straight from R2 via file_url & publish
      currentStep = 'publishing';
      setStage('publishing');
      const publishData = await publishReelFromR2Url({
        pageId: targetPage.fbPageId,
        fbUserId: parentFbUserId,
        sealedToken: cleanToken ? undefined : storedSealed,
        ...(cleanToken ? { accessToken: cleanToken } : {}),
        objectKey: uploadedObjectKey,
        description: caption,
        videoState: publishMode,
      });
      currentVideoId = publishData.videoId;
      uploadedObjectKey = null;

      // Persist newly supplied valid token (server-sealed ciphertext only)
      if (cleanToken && publishData.sealedToken && parentAccount && parentFbUserId) {
        await saveSealedToken({
          userId,
          accountId: parentAccount.id,
          fbUserId: parentFbUserId,
          sealedToken: publishData.sealedToken,
          tokenHint: publishData.tokenHint ?? undefined,
        });
        await updateFbAccountStatus(userId, parentAccount.id, 'connected');
        setAccessToken('');
        setOverrideToken(false);
        void onReload();
      } else if (cleanToken) {
        setAccessToken('');
        setOverrideToken(false);
      }

      await recordReelPost(userId, {
        accountId: targetPage.accountId,
        pageDocId: targetPage.id,
        fbPageId: targetPage.fbPageId,
        pageName: publishData.pageName || targetPage.name,
        videoId: publishData.videoId,
        caption,
        fileName: selectedFile.name,
        permalinkUrl: publishData.permalinkUrl,
        status: publishMode === 'DRAFT' ? 'draft' : 'published',
      });

      setLastResult({
        videoId: publishData.videoId,
        pageName: publishData.pageName || targetPage.name,
        videoState: publishMode,
        permalinkUrl: publishData.permalinkUrl,
      });
      setCaption('');
      handleClearFile();
      await refreshHistoryQuietly();
      onNotify(
        publishMode === 'DRAFT'
          ? `Reel saved as draft on ${targetPage.name}.`
          : `Reel published to ${targetPage.name}.`
      );
    } catch (err) {
      if (uploadedObjectKey) {
        void deleteR2Object(uploadedObjectKey);
      }
      const isTokenIssue = err instanceof MetaTokenError && err.tokenIssue;
      if (isTokenIssue) {
        setOverrideToken(true);
        if (parentAccount) {
          try {
            await updateFbAccountStatus(userId, parentAccount.id, 'token_expiring');
            await onReload();
          } catch {
            // Keep real token error visible
          }
        }
      }
      const message =
        err instanceof Error ? err.message : 'Reel upload failed. Please try again.';
      const stepLabel =
        currentStep === 'uploading'
          ? 'Cloudflare R2 upload failed'
          : 'Facebook publish failed';
      setFormError(`${stepLabel}: ${message}`);

      try {
        await recordReelPost(userId, {
          accountId: targetPage.accountId,
          pageDocId: targetPage.id,
          fbPageId: targetPage.fbPageId,
          pageName: targetPage.name,
          videoId: currentVideoId,
          caption,
          fileName: selectedFile.name,
          status: 'failed',
          errorMessage: `${stepLabel}: ${message}`,
        });
        await refreshHistoryQuietly();
      } catch {
        // Ignore history logging failure so real Meta error remains visible
      }
    } finally {
      setStage('idle');
      setUploadProgress(null);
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

  const connectedAccounts = accounts.filter((a) => a.status === 'connected').length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
          Post
        </h1>
        <p className="mt-1 text-sm text-[#526075]">
          Upload a single test Reel to verify your Facebook token, permissions, and
          Page publishing pipeline.
        </p>
      </div>

      {/* Live readiness strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 border border-[#E2E8F0] rounded-xl bg-white divide-y sm:divide-y-0 divide-[#E2E8F0] overflow-hidden">
        {[
          { label: 'Linked accounts', value: accounts.length },
          { label: 'Connected accounts', value: connectedAccounts },
          { label: 'Total pages', value: pages.length },
          { label: 'Ready for upload', value: publishablePages.length },
        ].map((item, idx) => (
          <div
            key={item.label}
            className={`p-5 ${idx % 2 === 1 ? 'border-l border-[#E2E8F0]' : ''} ${
              idx >= 2 ? 'sm:border-l sm:border-[#E2E8F0]' : ''
            }`}
          >
            <p className="text-xs font-medium text-[#526075]">{item.label}</p>
            <p className="mt-2 font-mono text-2xl font-medium text-[#0B1220] tabular-nums">
              {item.value.toLocaleString()}
            </p>
          </div>
        ))}
      </div>

      {publishablePages.length === 0 ? (
        <div className="rounded-xl border border-[#E2E8F0] bg-white px-6 py-16 text-center flex flex-col items-center">
          <div className="w-11 h-11 rounded-full bg-[#EEF3F8] text-[#1D4ED8] flex items-center justify-center mb-4">
            <Film className="w-5 h-5" aria-hidden="true" />
          </div>
          <h2 className="font-display text-lg font-bold text-[#0B1220]">
            No synced Facebook Pages ready yet
          </h2>
          <p className="mt-2 text-sm text-[#526075] max-w-[44ch] leading-relaxed">
            Connect a Facebook account with a Meta access token in Accounts first so
            your Pages sync with their Facebook Page ID.
          </p>
          <button
            type="button"
            onClick={onOpenAccounts}
            className="mt-6 min-h-[40px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
          >
            <Link2 className="w-4 h-4" aria-hidden="true" />
            <span>Go to Accounts</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Upload composer */}
          <div className="lg:col-span-7 rounded-xl border border-[#E2E8F0] bg-white p-5 sm:p-6">
            <div className="flex items-start justify-between gap-4 pb-4 border-b border-[#E2E8F0]">
              <div>
                <h2 className="font-display text-base font-bold text-[#0B1220]">
                  Test Reel Upload
                </h2>
                <p className="mt-0.5 text-xs text-[#64748B]">
                  Single-page MP4 / MOV upload (up to 100 MB) via Graph API v21.0.
                </p>
              </div>
              <a
                href="https://developers.facebook.com/tools/explorer/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-[#1D4ED8] hover:text-[#1E40AF] shrink-0"
              >
                <span>Graph Explorer</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            </div>

            <form onSubmit={handleSubmit} noValidate className="mt-5 space-y-4">
              {/* Target Page */}
              <div>
                <label
                  htmlFor="reel-target-page"
                  className="block text-xs font-medium text-[#0B1220] mb-1.5"
                >
                  Target Facebook Page
                </label>
                <CustomSelect
                  id="reel-target-page"
                  value={selectedPageDocId}
                  disabled={isBusy}
                  onChange={(val) => setSelectedPageDocId(val)}
                  searchPlaceholder="Search page name or ID..."
                  menuMinWidth={320}
                  options={publishablePages.map((pg) => {
                    const accName = accountById.get(pg.accountId)?.name;
                    const dotTone: SelectDotTone =
                      pg.status === 'active'
                        ? 'green'
                        : pg.status === 'paused'
                        ? 'amber'
                        : 'red';
                    return {
                      value: pg.id,
                      label: pg.name,
                      description: accName ? `Account: ${accName}` : undefined,
                      meta: pg.fbPageId ? `ID: ${pg.fbPageId}` : undefined,
                      dotTone,
                    };
                  })}
                />
              </div>

              {/* Connected Token Status (hidden input unless missing or Meta reports a token issue) */}
              {!needsTokenInput ? (
                <div className="rounded-lg border border-[#BBF7D0] bg-[#F0FDF4] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#166534]">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Using saved token ({displayTokenHint})
                      {selectedAccount ? ` from ${selectedAccount.name}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setOverrideToken(true)}
                    className="text-[11px] font-medium text-[#15803D] hover:underline whitespace-nowrap shrink-0"
                  >
                    Update token
                  </button>
                </div>
              ) : (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="reel-access-token"
                      className="block text-xs font-medium text-[#0B1220]"
                    >
                      Meta Access Token
                    </label>
                    {hasUsableToken && (
                      <button
                        type="button"
                        onClick={() => {
                          setOverrideToken(false);
                          setAccessToken('');
                        }}
                        className="text-[11px] font-medium text-[#1D4ED8] hover:underline"
                      >
                        Use saved ({displayTokenHint})
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      id="reel-access-token"
                      type={showToken ? 'text' : 'password'}
                      autoComplete="off"
                      value={accessToken}
                      disabled={isBusy}
                      onChange={(e) => {
                        setAccessToken(e.target.value);
                        if (formError) setFormError('');
                      }}
                      placeholder="EAA..."
                      className="w-full min-h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] pl-3.5 pr-11 text-sm font-mono text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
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
                  <p className="mt-1.5 text-[11px] text-[#64748B]">
                    Enter once to save &amp; sync securely (encrypted on the server). F10 will only ask again if Facebook reports a token issue.
                  </p>
                </div>
              )}

              {/* Video File Picker */}
              <div>
                <label
                  htmlFor="reel-video-file"
                  className="block text-xs font-medium text-[#0B1220] mb-1.5"
                >
                  Reel Video (9:16 MP4 / MOV)
                </label>

                {!selectedFile ? (
                  <label
                    htmlFor="reel-video-file"
                    className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-[#CBD5E1] bg-[#F7F9FC] hover:border-[#1D4ED8] hover:bg-[#EEF3F8]/60 px-4 py-8 cursor-pointer transition-colors text-center"
                  >
                    <Upload className="w-5 h-5 text-[#1D4ED8]" aria-hidden="true" />
                    <span className="text-sm font-medium text-[#0B1220]">
                      Click to choose a test video
                    </span>
                    <span className="text-[11px] text-[#64748B]">
                      MP4 or MOV · direct Cloudflare R2 upload up to 1 GB
                    </span>
                    <input
                      ref={fileInputRef}
                      id="reel-video-file"
                      type="file"
                      accept="video/mp4,video/quicktime,video/*"
                      disabled={isBusy}
                      onChange={handleFileChange}
                      className="sr-only"
                    />
                  </label>
                ) : (
                  <div className="rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] p-3 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-md bg-white border border-[#E2E8F0] flex items-center justify-center shrink-0">
                          <Film className="w-4 h-4 text-[#1D4ED8]" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[#0B1220] truncate">
                            {selectedFile.name}
                          </p>
                          <p className="text-[11px] font-mono text-[#64748B] tabular-nums">
                            {formatFileSize(selectedFile.size)}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={handleClearFile}
                        aria-label="Remove selected video"
                        className="w-8 h-8 inline-flex items-center justify-center rounded-md text-[#64748B] hover:text-[#B91C1C] hover:bg-white disabled:opacity-50"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    {previewUrl && (
                      <video
                        src={previewUrl}
                        controls
                        muted
                        playsInline
                        className="w-full max-h-[220px] rounded-md bg-[#0B1220] object-contain"
                      />
                    )}
                  </div>
                )}
              </div>

              {/* Caption */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="reel-caption"
                    className="text-xs font-medium text-[#0B1220]"
                  >
                    Caption <span className="font-normal text-[#64748B]">(optional)</span>
                  </label>
                  <span className="text-[11px] font-mono text-[#64748B] tabular-nums">
                    {caption.length}/2200
                  </span>
                </div>
                <textarea
                  id="reel-caption"
                  rows={3}
                  maxLength={2200}
                  disabled={isBusy}
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Write a test caption or hashtags..."
                  className="w-full rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3.5 py-2.5 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60 resize-y"
                />
              </div>

              {/* Publish Mode */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div
                  role="tablist"
                  aria-label="Reel publish mode"
                  className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#E6ECF3]"
                >
                  {(
                    [
                      ['DRAFT', 'Save as draft'],
                      ['PUBLISHED', 'Publish now'],
                    ] as [PublishMode, string][]
                  ).map(([mode, label]) => {
                    const active = publishMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        disabled={isBusy}
                        aria-selected={active}
                        onClick={() => setPublishMode(mode)}
                        className={`min-h-[32px] px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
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

                <button
                  type="submit"
                  disabled={isBusy}
                  className="min-h-[42px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-sm font-semibold text-white inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
                >
                  {isBusy ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>
                        {stage === 'starting'
                          ? 'Starting...'
                          : stage === 'uploading'
                          ? 'Uploading...'
                          : 'Publishing...'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        {publishMode === 'DRAFT' ? 'Upload Test Draft' : 'Publish Test Reel'}
                      </span>
                    </>
                  )}
                </button>
              </div>

              {/* Cloudflare R2 setup reminder (only shown when env vars are missing) */}
              {r2Status && !r2Status.configured && (
                <div className="rounded-lg border border-[#F59E0B]/35 bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E] leading-relaxed">
                  <span className="font-semibold">Cloudflare R2 not configured yet.</span>{' '}
                  Add <span className="font-mono">{r2Status.missing.join(', ')}</span> in your server / Vercel environment variables to enable direct video uploads.
                </div>
              )}

              {/* Live Cloudflare R2 -> Meta progress indicator */}
              {isBusy && (
                <div className="pt-3 border-t border-[#E2E8F0] space-y-2.5">
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    {[
                      {
                        id: 'uploading',
                        label:
                          stage === 'uploading' && uploadProgress
                            ? `1. Upload to R2 (${uploadProgress.percent}%)`
                            : '1. Upload to R2',
                      },
                      { id: 'publishing', label: '2. Send to Facebook & publish' },
                    ].map((step, index) => {
                      const order = ['uploading', 'publishing'];
                      const activeIdx = order.indexOf(stage);
                      const done = index < activeIdx;
                      const current = index === activeIdx;
                      return (
                        <div
                          key={step.id}
                          className={`flex items-center gap-1.5 font-medium ${
                            done
                              ? 'text-[#15803D]'
                              : current
                              ? 'text-[#1D4ED8]'
                              : 'text-[#94A3B8]'
                          }`}
                        >
                          {done ? (
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          ) : current ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                          ) : (
                            <span className="w-3.5 h-3.5 rounded-full border border-current shrink-0" />
                          )}
                          <span className="truncate">{step.label}</span>
                        </div>
                      );
                    })}
                  </div>
                  {stage === 'uploading' && uploadProgress && (
                    <div className="space-y-1">
                      <div className="h-1.5 w-full rounded-full bg-[#E2E8F0] overflow-hidden">
                        <div
                          className="h-full bg-[#1D4ED8] transition-all duration-150"
                          style={{ width: `${Math.max(2, uploadProgress.percent)}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] font-mono text-[#64748B]">
                        <span>
                          {formatFileSize(uploadProgress.loaded)} / {formatFileSize(uploadProgress.total)}
                        </span>
                        <span>Direct to Cloudflare R2</span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {formError && (
                <div
                  role="alert"
                  className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-medium text-[#B91C1C] leading-relaxed"
                >
                  {formError}
                </div>
              )}

              {lastResult && (
                <div
                  role="status"
                  className="rounded-lg border border-[#BBF7D0] bg-[#F0FDF4] px-3.5 py-3 text-xs text-[#166534] flex flex-wrap items-center justify-between gap-2"
                >
                  <div>
                    <p className="font-semibold">
                      {lastResult.videoState === 'DRAFT'
                        ? 'Test Reel saved as draft'
                        : 'Test Reel published successfully'}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] opacity-90">
                      {lastResult.pageName} · Video ID: {lastResult.videoId}
                    </p>
                  </div>
                  {lastResult.permalinkUrl &&
                    lastResult.permalinkUrl.startsWith('https://') && (
                      <a
                        href={lastResult.permalinkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[#15803D] hover:underline whitespace-nowrap shrink-0"
                      >
                        <span>View on Facebook</span>
                        <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      </a>
                    )}
                </div>
              )}
            </form>
          </div>

          {/* Recent test uploads */}
          <div className="lg:col-span-5 rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E8F0]">
              <h2 className="font-display text-base font-bold text-[#0B1220]">
                Recent Test Uploads
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">
                Latest upload results saved for this workspace.
              </p>
            </div>

            {historyLoading ? (
              <div className="p-5 space-y-3">
                {Array.from({ length: 3 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-14 rounded-lg bg-[#F7F9FC] animate-pulse"
                  />
                ))}
              </div>
            ) : history.length === 0 ? (
              <div className="px-5 py-14 text-center">
                <p className="text-sm font-medium text-[#0B1220]">
                  No uploads yet
                </p>
                <p className="mt-1 text-xs text-[#64748B]">
                  Run a test upload to verify your setup.
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-[#E2E8F0]">
                {history.map((item) => (
                  <li key={item.id} className="px-5 py-4 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#0B1220] truncate">
                          {item.pageName}
                        </p>
                        <p className="text-[11px] text-[#64748B] tabular-nums">
                          {formatTimestamp(item.createdAt)}
                          {item.fileName ? ` · ${item.fileName}` : ''}
                        </p>
                      </div>
                      <PostStatusLabel status={item.status} />
                    </div>

                    {item.caption && (
                      <p className="text-xs text-[#526075] line-clamp-2">
                        {item.caption}
                      </p>
                    )}

                    {item.errorMessage && (
                      <p className="text-[11px] text-[#B91C1C] leading-snug">
                        {item.errorMessage}
                      </p>
                    )}

                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <div className="flex items-center gap-3 min-w-0">
                        {item.videoId && (
                          <span className="text-[11px] font-mono text-[#64748B] truncate">
                            ID: {item.videoId}
                          </span>
                        )}
                        {item.permalinkUrl &&
                          item.permalinkUrl.startsWith('https://') && (
                            <a
                              href={item.permalinkUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1D4ED8] hover:underline whitespace-nowrap shrink-0"
                            >
                              <span>Open</span>
                              <ExternalLink className="w-3 h-3" aria-hidden="true" />
                            </a>
                          )}
                      </div>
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
        </div>
      )}
    </div>
  );
}
