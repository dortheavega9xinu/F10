import { useState, useMemo, useRef, useEffect, type DragEvent, type ChangeEvent } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudUpload,
  FileArchive,
  FileSpreadsheet,
  ImagePlus,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { PageAvatar } from '../ui/PageAvatar';
import { CustomSelect } from '../ui/CustomSelect';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { PagePickerModal } from './PagePickerModal';
import {
  MetaTokenError,
  deletePhotoScheduleJob,
  enqueuePhotoScheduleJob,
  fetchPhotoScheduleJobs,
  presignR2ImageUpload,
  tickPhotoScheduleJob,
  type FbAccount,
  type FbPage,
  type PhotoQueueJob,
} from '../../workspaceApi';

interface ImagePostSectionProps {
  accounts: FbAccount[];
  pages: FbPage[];
  sealedTokens: Map<string, string>;
  readyTokenHints: Map<string, string>;
  onOpenAccounts: () => void;
  onNotify?: (toast: string) => void;
}

type ImageItemStatus = 'pending' | 'uploading' | 'uploaded' | 'error';

interface QueuedImageItem {
  id: string;
  file: File;
  previewUrl: string;
  caption: string;
  status: ImageItemStatus;
  uploadedObjectKey?: string;
  error?: string;
  scheduledUnix?: number;
}

type ConfirmAction =
  | { kind: 'remove_one'; id: string; fileName: string }
  | { kind: 'clear_all' }
  | { kind: 'clear_captions' }
  | { kind: 'cancel_run' }
  | { kind: 'delete_job'; jobId: string; pageName: string; pendingCount: number };

const MAX_BATCH_IMAGES = 100;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_ZIP_FILE_BYTES = 350 * 1024 * 1024; // 350 MB max ZIP archive
const MAX_ZIP_EXTRACTED_BYTES = 250 * 1024 * 1024; // Zip-bomb safety cap
const MAX_CAPTION_FILE_BYTES = 2 * 1024 * 1024; // 2 MB max .csv/.txt file
const MIN_LEAD_MS = 10 * 60 * 1000; // Strict 10-minute minimum lead time before posting
const MAX_SCHEDULE_AHEAD_MS = 29 * 24 * 60 * 60 * 1000; // Safe inside Meta's 30-day API cap

const DEFAULT_TIME_PRESETS: Record<number, string[]> = {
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

function makeLocalId(): string {
  return `img_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatScheduleSlot(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  return d.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function isSupportedImageFile(file: File): boolean {
  const t = file.type.trim().toLowerCase();
  if (t === 'image/jpeg' || t === 'image/jpg' || t === 'image/png' || t === 'image/webp') {
    return true;
  }
  const lower = file.name.toLowerCase();
  return lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp');
}

function isSupportedImageName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp');
}

function getImageMimeFromName(name: string): 'image/jpeg' | 'image/png' | 'image/webp' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function isZipFile(file: File): boolean {
  const t = file.type.trim().toLowerCase();
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    t === 'application/zip' ||
    t === 'application/x-zip-compressed'
  );
}

function getSafeZipBaseName(entryPath: string): string | null {
  const normalized = entryPath.replace(/\\/g, '/');
  if (
    normalized.includes('..') ||
    normalized.startsWith('__MACOSX/') ||
    normalized.includes('/__MACOSX/')
  ) {
    return null;
  }
  const segments = normalized.split('/').filter(Boolean);
  const base = segments[segments.length - 1];
  if (!base || base.startsWith('.') || base.startsWith('._')) return null;
  return base.slice(0, 140);
}

function getFileStem(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return (dot > 0 ? fileName.slice(0, dot) : fileName).toLowerCase().trim();
}

/**
 * Full RFC-4180 CSV row parser supporting quoted newlines and escaped quotes.
 */
function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

/**
 * Parse a .txt or .csv caption file into either a filename-to-caption map
 * (for 2-column CSVs with filename + caption headers) or sequential 1-per-line captions.
 */
function parseSmartCaptions(
  rawText: string,
  fileName: string
): { lines: string[]; byFileName: Map<string, string> } {
  const byFileName = new Map<string, string>();
  const isCsv = fileName.toLowerCase().endsWith('.csv');

  if (isCsv) {
    const rows = parseCsvRows(rawText);
    if (rows.length === 0) return { lines: [], byFileName };

    // Detect 2+ column CSV with filename + caption columns
    const header = rows[0].map((h) => h.toLowerCase().trim());
    const fileCol = header.findIndex((h) =>
      /^(file|filename|file_name|image|image_name|photo|media|name)$/i.test(h)
    );
    const captionCol = header.findIndex((h) =>
      /^(caption|captions|message|text|description|post caption|copy)$/i.test(h)
    );

    if (fileCol >= 0 && captionCol >= 0 && fileCol !== captionCol) {
      const sequential: string[] = [];
      for (let i = 1; i < rows.length; i++) {
        const rawFile = (rows[i][fileCol] ?? '').replace(/\\/g, '/');
        const base = rawFile.split('/').filter(Boolean).pop()?.toLowerCase().trim() || '';
        const cap = (rows[i][captionCol] ?? '').slice(0, 2200);
        if (cap) sequential.push(cap);
        if (base && cap) {
          byFileName.set(base, cap);
          byFileName.set(getFileStem(base), cap);
        }
      }
      return { lines: sequential, byFileName };
    }

    // Single-column / headerless CSV: take first column (or captionCol if present)
    const targetCol = captionCol >= 0 ? captionCol : 0;
    let lines = rows.map((r) => (r[targetCol] ?? '').trim()).filter((l) => l.length > 0);
    if (
      lines.length > 1 &&
      /^(caption|captions|message|text|post caption|description)$/i.test(lines[0])
    ) {
      lines = lines.slice(1);
    }
    return { lines: lines.map((l) => l.slice(0, 2200)), byFileName };
  }

  let lines = rawText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (
    lines.length > 1 &&
    /^(caption|captions|message|text|post caption|description)$/i.test(lines[0])
  ) {
    lines = lines.slice(1);
  }
  return { lines: lines.map((l) => l.slice(0, 2200)), byFileName };
}

/**
 * Parse a .txt or .csv caption file into 1 caption per line/row.
 * Handles UTF-8 BOM, CRLF/LF, quoted CSV fields, and skips an optional "caption" header row.
 */
function parseCaptionFile(rawText: string, fileName: string): string[] {
  return parseSmartCaptions(rawText, fileName).lines;
}

async function extractZipBundle(
  zipFile: File,
  remainingSlots: number
): Promise<{
  items: Array<{ file: File; caption: string }>;
  rejected: string[];
  captionSourceName: string;
  captionCount: number;
}> {
  if (zipFile.size > MAX_ZIP_FILE_BYTES) {
    throw new Error(`${zipFile.name} exceeds the 350 MB ZIP upload limit.`);
  }

  const zip = await JSZip.loadAsync(zipFile);
  const imageEntries: Array<{ baseName: string; entry: JSZip.JSZipObject }> = [];
  const captionEntries: Array<{ baseName: string; entry: JSZip.JSZipObject }> = [];

  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const baseName = getSafeZipBaseName(relativePath);
    if (!baseName) return;
    const lower = baseName.toLowerCase();
    if (isSupportedImageName(lower)) {
      imageEntries.push({ baseName, entry });
    } else if (lower.endsWith('.csv') || lower.endsWith('.txt')) {
      captionEntries.push({ baseName, entry });
    }
  });

  // Natural sort so 1.jpg, 2.jpg, ..., 10.jpg stay in correct numeric order
  imageEntries.sort((a, b) =>
    a.baseName.localeCompare(b.baseName, undefined, { numeric: true, sensitivity: 'base' })
  );

  const imageStems = new Set(imageEntries.map((img) => getFileStem(img.baseName)));

  // Detect master caption file (.csv/.txt) vs per-image sidecar .txt files
  const sidecarEntries = new Map<string, JSZip.JSZipObject>();
  const masterCandidates: Array<{ baseName: string; entry: JSZip.JSZipObject }> = [];

  for (const cap of captionEntries) {
    const stem = getFileStem(cap.baseName);
    const isTxt = cap.baseName.toLowerCase().endsWith('.txt');
    if (isTxt && imageStems.has(stem) && captionEntries.length > 1) {
      sidecarEntries.set(stem, cap.entry);
    } else {
      masterCandidates.push(cap);
    }
  }

  // Prefer files named like "captions.csv" / "captions.txt", then .csv before .txt
  masterCandidates.sort((a, b) => {
    const score = (name: string) => {
      const lower = name.toLowerCase();
      let s = 0;
      if (/(caption|message|copy|post|text)/.test(lower)) s += 10;
      if (lower.endsWith('.csv')) s += 3;
      return s;
    };
    return score(b.baseName) - score(a.baseName);
  });

  let parsedMaster: { lines: string[]; byFileName: Map<string, string> } | null = null;
  let captionSourceName = '';
  let captionCount = 0;
  let extractedBytes = 0;

  if (masterCandidates.length > 0) {
    const chosen = masterCandidates[0];
    const bytes = await chosen.entry.async('uint8array');
    if (bytes.byteLength <= MAX_CAPTION_FILE_BYTES) {
      extractedBytes += bytes.byteLength;
      const text = new TextDecoder('utf-8').decode(bytes);
      const parsed = parseSmartCaptions(text, chosen.baseName);
      if (parsed.lines.length > 0 || parsed.byFileName.size > 0) {
        parsedMaster = parsed;
        captionSourceName = chosen.baseName;
      }
    }
  }

  const rejected: string[] = [];
  const extractedItems: Array<{ file: File; caption: string }> = [];

  for (let i = 0; i < imageEntries.length; i++) {
    if (extractedItems.length >= remainingSlots) {
      rejected.push(`Batch limit of ${MAX_BATCH_IMAGES} images reached.`);
      break;
    }

    const { baseName, entry } = imageEntries[i];
    const buffer = await entry.async('arraybuffer');
    if (buffer.byteLength > MAX_IMAGE_BYTES) {
      rejected.push(`${baseName} (exceeds 10 MB)`);
      continue;
    }
    if (extractedBytes + buffer.byteLength > MAX_ZIP_EXTRACTED_BYTES) {
      rejected.push('ZIP extracted size exceeded 250 MB safety limit.');
      break;
    }
    extractedBytes += buffer.byteLength;

    const mime = getImageMimeFromName(baseName);
    const file = new File([buffer], baseName, { type: mime });
    const stem = getFileStem(baseName);
    const lowerBase = baseName.toLowerCase();

    let caption = '';
    if (parsedMaster) {
      if (parsedMaster.byFileName.size > 0) {
        caption =
          parsedMaster.byFileName.get(lowerBase) ??
          parsedMaster.byFileName.get(stem) ??
          '';
      } else {
        const idx = extractedItems.length;
        caption = parsedMaster.lines[idx] ?? '';
      }
    } else if (sidecarEntries.has(stem)) {
      const sideEntry = sidecarEntries.get(stem)!;
      const sideBytes = await sideEntry.async('uint8array');
      if (sideBytes.byteLength <= 128 * 1024 && extractedBytes + sideBytes.byteLength <= MAX_ZIP_EXTRACTED_BYTES) {
        extractedBytes += sideBytes.byteLength;
        caption = new TextDecoder('utf-8').decode(sideBytes).replace(/^\uFEFF/, '').trim().slice(0, 2200);
        if (!captionSourceName) captionSourceName = 'per-image .txt files';
      }
    }

    if (caption) captionCount += 1;
    extractedItems.push({ file, caption });
  }

  return {
    items: extractedItems,
    rejected,
    captionSourceName,
    captionCount,
  };
}

function buildScheduleTimestamps(params: {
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
      const hh = Math.max(0, Math.min(23, Number(m[1])));
      const mm = Math.max(0, Math.min(59, Number(m[2])));
      return { hh, mm, total: hh * 60 + mm };
    })
    .filter((x): x is { hh: number; mm: number; total: number } => x !== null)
    .sort((a, b) => a.total - b.total);

  if (sortedMinutes.length === 0) {
    return { timestamps: [], movedToOneHour: 0, movedFlags: [], overflowCount: 0 };
  }

  const minAllowedMs = nowMs + MIN_LEAD_MS;
  const oneHourLaterMs = nowMs + 60 * 60 * 1000;
  const maxAllowedMs = nowMs + MAX_SCHEDULE_AHEAD_MS;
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
        // Move this specific past / <10m post to 1 hour from now (+5m gap if multiple collide)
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

function uploadFileDirectToR2(uploadUrl: string, file: File, contentType: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`R2 upload failed (HTTP ${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error while uploading image to Cloudflare R2.'));
    xhr.onabort = () => reject(new Error('Image upload was canceled.'));
    xhr.send(file);
  });
}

function formatRelativeWait(targetMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.ceil(diffSec / 60);
  return `${min} min`;
}

export function ImagePostSection({
  accounts,
  pages,
  sealedTokens,
  readyTokenHints,
  onOpenAccounts,
  onNotify,
}: ImagePostSectionProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captionInputRef = useRef<HTMLInputElement | null>(null);
  const cancelRef = useRef(false);

  const [selectedPageId, setSelectedPageId] = useState<string>('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const [items, setItems] = useState<QueuedImageItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [zipExtracting, setZipExtracting] = useState(false);
  const [uploadNotice, setUploadNotice] = useState('');

  // Caption file info
  const [captionFileName, setCaptionFileName] = useState('');
  const [captionFileCount, setCaptionFileCount] = useState(0);

  // Master Scheduler config
  const [startDate, setStartDate] = useState<string>(() => getTodayDateString());
  const [postsPerDay, setPostsPerDay] = useState<number>(3);
  const [timeSlots, setTimeSlots] = useState<string[]>(() => DEFAULT_TIME_PRESETS[3]);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Scheduling runner state
  const [running, setRunning] = useState(false);
  const [enqueuing, setEnqueuing] = useState(false);
  const [runError, setRunError] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<ConfirmAction | null>(null);

  // Server-backed queue jobs state
  const [serverJobs, setServerJobs] = useState<PhotoQueueJob[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState('');
  const [cronConfigured, setCronConfigured] = useState(true);
  const [persistentKeyConfigured, setPersistentKeyConfigured] = useState(true);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const photoTickInFlightRef = useRef(false);
  const serverJobsRef = useRef<PhotoQueueJob[]>([]);
  useEffect(() => {
    serverJobsRef.current = serverJobs;
  }, [serverJobs]);

  const timezone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time';
    } catch {
      return 'Local time';
    }
  }, []);

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  const selectedPage = useMemo(
    () => pages.find((p) => p.id === selectedPageId) ?? null,
    [pages, selectedPageId]
  );

  const selectedAccount = selectedPage ? accountById.get(selectedPage.accountId) : undefined;
  const selectedFbUserId = selectedAccount?.fbUserId ?? '';
  const hasToken = Boolean(
    selectedFbUserId &&
      (readyTokenHints.has(selectedFbUserId) || sealedTokens.has(selectedFbUserId))
  );

  // Periodically refresh "now" every 30s so past slots roll forward cleanly
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      items.forEach((it) => URL.revokeObjectURL(it.previewUrl));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warn user before leaving only while local files are still uploading to R2 storage
  useEffect(() => {
    if (!running && !enqueuing) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [running, enqueuing]);

  const loadServerJobs = async (silent = false) => {
    if (!silent) setJobsLoading(true);
    try {
      const res = await fetchPhotoScheduleJobs();
      setServerJobs(res.jobs);
      setCronConfigured(res.cronConfigured);
      setPersistentKeyConfigured(res.persistentKeyConfigured);
      if (!silent) setJobsError('');
    } catch (err) {
      if (!silent) {
        setJobsError(err instanceof Error ? err.message : 'Could not load background jobs.');
      }
    } finally {
      if (!silent) setJobsLoading(false);
    }
  };

  // Load existing background queue jobs on mount
  useEffect(() => {
    void loadServerJobs(false);
  }, []);

  // Poll active background jobs & gently tick pending ones while tab is open
  const hasActiveServerJobs = useMemo(
    () =>
      serverJobs.some(
        (j) =>
          j.pendingCount > 0 &&
          (j.status === 'queued' || j.status === 'processing' || j.status === 'rate_limited')
      ),
    [serverJobs]
  );

  const isPhotoJobReadyToTick = (j: PhotoQueueJob, now: number): boolean => {
    if (j.pendingCount <= 0) return false;
    if ((j.status === 'queued' || j.status === 'rate_limited') && j.nextAttemptAt <= now) {
      return true;
    }
    if (j.status === 'processing' && (j.processingUntil ?? 0) <= now) {
      return true;
    }
    return false;
  };

  const pendingPhotoTickJobIdRef = useRef<string | null>(null);

  const runPhotoTick = (jobId: string, options?: { force?: boolean; showBusy?: boolean }) => {
    if (photoTickInFlightRef.current && !options?.force) {
      if (options?.showBusy) pendingPhotoTickJobIdRef.current = jobId;
      return;
    }
    photoTickInFlightRef.current = true;
    if (options?.showBusy) setBusyJobId(jobId);

    void tickPhotoScheduleJob(
      jobId,
      undefined,
      options?.force ? { force: true } : undefined
    )
      .then((res) => {
        setServerJobs((prev) =>
          prev.map((j) => (j.jobId === res.job.jobId ? res.job : j))
        );
        setJobsError('');
      })
      .catch((err) => {
        setJobsError(
          err instanceof Error
            ? err.message
            : 'Temporary error advancing photo schedule queue. Retrying automatically…'
        );
        void loadServerJobs(true);
      })
      .finally(() => {
        photoTickInFlightRef.current = false;
        if (options?.showBusy) setBusyJobId(null);
        const queuedNext = pendingPhotoTickJobIdRef.current;
        if (queuedNext) {
          pendingPhotoTickJobIdRef.current = null;
          window.setTimeout(() => runPhotoTick(queuedNext, { showBusy: true }), 150);
        }
      });
  };

  useEffect(() => {
    if (!hasActiveServerJobs) return;
    const step = () => {
      if (photoTickInFlightRef.current) return;
      const now = Date.now();
      const dueJob = serverJobsRef.current.find((j) => isPhotoJobReadyToTick(j, now));
      if (dueJob) {
        runPhotoTick(dueJob.jobId);
      } else {
        void loadServerJobs(true);
      }
    };
    const initialKick = window.setTimeout(step, 500);
    const timer = window.setInterval(step, 8000);
    return () => {
      window.clearTimeout(initialKick);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActiveServerJobs]);

  const autoResumedPhotoJobsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (sealedTokens.size > 0) {
      autoResumedPhotoJobsRef.current.clear();
    }
  }, [sealedTokens]);

  useEffect(() => {
    if (sealedTokens.size === 0 || photoTickInFlightRef.current) return;
    const candidate = serverJobs.find(
      (j) =>
        j.pendingCount > 0 &&
        j.status === 'needs_token' &&
        !autoResumedPhotoJobsRef.current.has(j.jobId)
    );
    if (!candidate) return;
    const pageMatch = pages.find((p) => p.fbPageId === candidate.pageId);
    const accMatch = pageMatch ? accountById.get(pageMatch.accountId) : undefined;
    const fbUserId = accMatch?.fbUserId;
    const sealed = fbUserId ? sealedTokens.get(fbUserId) : undefined;
    if (!fbUserId || !sealed) return;
    autoResumedPhotoJobsRef.current.add(candidate.jobId);
    photoTickInFlightRef.current = true;
    void tickPhotoScheduleJob(candidate.jobId, {
      fbUserId,
      sealedToken: sealed,
    })
      .then((res) => {
        setServerJobs((prev) => prev.map((j) => (j.jobId === res.job.jobId ? res.job : j)));
        setJobsError('');
      })
      .catch(() => {
        // Silent; Resume remains available only if token is truly invalid
      })
      .finally(() => {
        photoTickInFlightRef.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverJobs, sealedTokens, pages, accountById]);

  // Keep timeSlots length synced with postsPerDay
  const handlePostsPerDayChange = (nextCount: number) => {
    const clamped = Math.max(1, Math.min(12, nextCount));
    setPostsPerDay(clamped);
    setTimeSlots((prev) => {
      if (prev.length === clamped) return prev;
      if (prev.length > clamped) return prev.slice(0, clamped);
      const preset = DEFAULT_TIME_PRESETS[clamped] ?? [];
      const next = [...prev];
      for (let i = prev.length; i < clamped; i++) {
        next.push(preset[i] ?? '12:00');
      }
      return next;
    });
  };

  const handleTimeSlotChange = (index: number, value: string) => {
    setTimeSlots((prev) => prev.map((s, i) => (i === index ? value : s)));
  };

  const handleApplyPreset = () => {
    setTimeSlots(DEFAULT_TIME_PRESETS[postsPerDay] ?? ['10:00']);
  };

  // Compute live schedule timestamps for all queued local items
  const pendingItemsCount = items.length;

  const schedulePlan = useMemo(
    () =>
      buildScheduleTimestamps({
        count: pendingItemsCount,
        startDate,
        timeSlots,
        nowMs: nowTick,
      }),
    [pendingItemsCount, startDate, timeSlots, nowTick]
  );

  // Map item id -> calculated Unix timestamp
  const plannedTimeById = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((item, idx) => {
      const ts = schedulePlan.timestamps[idx];
      if (ts !== undefined) map.set(item.id, ts);
    });
    return map;
  }, [items, schedulePlan.timestamps]);

  const stats = useMemo(() => {
    let uploaded = 0;
    let failed = 0;
    let pending = 0;
    for (const it of items) {
      if (it.status === 'uploaded') uploaded += 1;
      else if (it.status === 'error') failed += 1;
      else pending += 1;
    }
    const firstTs = schedulePlan.timestamps[0];
    const lastTs = schedulePlan.timestamps[schedulePlan.timestamps.length - 1];
    return { uploaded, failed, pending, firstTs, lastTs };
  }, [items, schedulePlan.timestamps]);

  const hasDuplicateSlots = useMemo(() => {
    const normalized = timeSlots.filter(Boolean);
    return new Set(normalized).size !== normalized.length;
  }, [timeSlots]);

  const addImageFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    if (!selectedPage) {
      setPickerOpen(true);
      return;
    }

    const incoming = Array.from(fileList);
    const zipFiles = incoming.filter((f) => isZipFile(f));
    const regularFiles = incoming.filter((f) => !isZipFile(f));

    const rejected: string[] = [];
    const added: QueuedImageItem[] = [];
    let remainingSlots = Math.max(0, MAX_BATCH_IMAGES - items.length);

    // 1. Handle direct image files (and allow dropping a lone caption .txt/.csv alongside!)
    for (const file of regularFiles) {
      if (remainingSlots <= 0) {
        rejected.push(`Batch limit of ${MAX_BATCH_IMAGES} images reached.`);
        break;
      }
      if (!isSupportedImageFile(file)) {
        rejected.push(`${file.name} (unsupported format — use JPG, PNG, WebP, or ZIP)`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        rejected.push(`${file.name} (exceeds 10 MB)`);
        continue;
      }
      added.push({
        id: makeLocalId(),
        file,
        previewUrl: URL.createObjectURL(file),
        caption: '',
        status: 'pending',
      });
      remainingSlots -= 1;
    }

    // 2. Smartly extract ZIP archive(s): auto-detect images + CSV/TXT captions inside
    if (zipFiles.length > 0) {
      setZipExtracting(true);
      let detectedCaptionSource = '';
      let detectedCaptionCount = 0;

      try {
        for (const zipFile of zipFiles) {
          if (remainingSlots <= 0) {
            rejected.push(`Batch limit of ${MAX_BATCH_IMAGES} images reached.`);
            break;
          }
          try {
            const bundle = await extractZipBundle(zipFile, remainingSlots);
            for (const entry of bundle.items) {
              added.push({
                id: makeLocalId(),
                file: entry.file,
                previewUrl: URL.createObjectURL(entry.file),
                caption: entry.caption,
                status: 'pending',
              });
              remainingSlots -= 1;
            }
            rejected.push(...bundle.rejected);
            if (bundle.captionSourceName) {
              detectedCaptionSource = `${zipFile.name} (${bundle.captionSourceName})`;
              detectedCaptionCount += bundle.captionCount;
            }
            if (bundle.items.length === 0 && bundle.rejected.length === 0) {
              rejected.push(`${zipFile.name} contains no supported JPG/PNG/WebP images.`);
            }
          } catch (err) {
            rejected.push(
              err instanceof Error ? err.message : `Could not read ${zipFile.name}.`
            );
          }
        }
      } finally {
        setZipExtracting(false);
      }

      if (detectedCaptionSource && detectedCaptionCount > 0) {
        setCaptionFileName(detectedCaptionSource);
        setCaptionFileCount(detectedCaptionCount);
        onNotify?.(
          `Detected ${added.length} image(s) and ${detectedCaptionCount} caption(s) from ${detectedCaptionSource}.`
        );
      } else if (added.length > 0) {
        onNotify?.(`Extracted ${added.length} image(s) from ZIP archive.`);
      }
    }

    if (added.length > 0) {
      setItems((prev) => [...prev, ...added]);
    }
    setUploadNotice(rejected.length > 0 ? rejected.slice(0, 3).join(' · ') : '');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCaptionFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const lines = parseCaptionFile(raw, file.name);
      if (lines.length === 0) {
        setUploadNotice('Caption file appears empty. Put 1 caption per line.');
        return;
      }
      setCaptionFileName(file.name);
      setCaptionFileCount(lines.length);
      setItems((prev) =>
        prev.map((it, idx) => ({
          ...it,
          caption: lines[idx] !== undefined ? lines[idx] : it.caption,
        }))
      );
      setUploadNotice('');
      onNotify?.(`Loaded ${lines.length} caption(s) from ${file.name}.`);
    } catch {
      setUploadNotice('Could not read caption file. Please upload a UTF-8 .txt or .csv file.');
    } finally {
      if (captionInputRef.current) captionInputRef.current.value = '';
    }
  };

  const handleMoveItem = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const temp = next[index];
      next[index] = next[target];
      next[target] = temp;
      return next;
    });
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (zipExtracting || running || enqueuing) return;
    void addImageFiles(e.dataTransfer.files);
  };

  const handleConfirmAction = () => {
    if (!pendingConfirm) return;
    if (pendingConfirm.kind === 'remove_one') {
      const targetId = pendingConfirm.id;
      setItems((prev) => {
        const found = prev.find((i) => i.id === targetId);
        if (found) URL.revokeObjectURL(found.previewUrl);
        return prev.filter((i) => i.id !== targetId);
      });
    } else if (pendingConfirm.kind === 'clear_all') {
      setItems((prev) => {
        prev.forEach((i) => URL.revokeObjectURL(i.previewUrl));
        return [];
      });
      setCaptionFileName('');
      setCaptionFileCount(0);
      setRunError('');
    } else if (pendingConfirm.kind === 'clear_captions') {
      setItems((prev) => prev.map((i) => ({ ...i, caption: '' })));
      setCaptionFileName('');
      setCaptionFileCount(0);
    } else if (pendingConfirm.kind === 'cancel_run') {
      cancelRef.current = true;
    } else if (pendingConfirm.kind === 'delete_job') {
      const targetJobId = pendingConfirm.jobId;
      setBusyJobId(targetJobId);
      void deletePhotoScheduleJob(targetJobId)
        .then(() => {
          setServerJobs((prev) => prev.filter((j) => j.jobId !== targetJobId));
          onNotify?.('Background job canceled and unused images cleaned from storage.');
        })
        .catch((err) => {
          setJobsError(err instanceof Error ? err.message : 'Could not cancel background job.');
        })
        .finally(() => setBusyJobId(null));
    }
    setPendingConfirm(null);
  };

  const handleResumeJobWithToken = async (job: PhotoQueueJob) => {
    // Pick matching connected account token for this page
    const pageMatch = pages.find((p) => p.fbPageId === job.pageId);
    const acc = pageMatch ? accountById.get(pageMatch.accountId) : undefined;
    const fbUserId = acc?.fbUserId ?? '';
    if (!fbUserId) {
      onOpenAccounts();
      return;
    }
    setBusyJobId(job.jobId);
    try {
      const res = await tickPhotoScheduleJob(job.jobId, {
        fbUserId,
        sealedToken: sealedTokens.get(fbUserId),
      });
      setServerJobs((prev) => prev.map((j) => (j.jobId === res.job.jobId ? res.job : j)));
      onNotify?.(`Resumed queue for ${job.pageName}.`);
    } catch (err) {
      setJobsError(err instanceof Error ? err.message : 'Could not resume job.');
    } finally {
      setBusyJobId(null);
    }
  };

  const runMasterSchedule = async (onlyFailed = false) => {
    if (!selectedPage || !selectedPage.fbPageId) {
      setRunError('Select a synced Facebook Page first.');
      return;
    }
    if (!selectedFbUserId || !hasToken) {
      setRunError('Reconnect this Page’s Facebook account in Accounts to schedule posts.');
      return;
    }
    if (items.length === 0) return;

    // Lock snapshot of planned timestamps enforcing strict 10-minute minimum
    const freshNow = Date.now();
    setNowTick(freshNow);
    const freshPlan = buildScheduleTimestamps({
      count: items.length,
      startDate,
      timeSlots,
      nowMs: freshNow,
    });
    if (freshPlan.overflowCount > 0) {
      setRunError(
        `${freshPlan.overflowCount} post(s) fall past Facebook’s 29-day API scheduling limit. Increase posts per day or reduce batch size.`
      );
      return;
    }
    if (freshPlan.timestamps.length < items.length) {
      setRunError('Could not calculate schedule times for all images. Check your start date and time slots.');
      return;
    }

    cancelRef.current = false;
    setRunning(true);
    setRunError('');

    const uploadedKeysById = new Map<string, string>();
    for (const it of items) {
      if (it.uploadedObjectKey) uploadedKeysById.set(it.id, it.uploadedObjectKey);
    }

    let uploadFailures = 0;
    for (let i = 0; i < items.length; i++) {
      if (cancelRef.current) break;
      const item = items[i];
      if (onlyFailed && item.status !== 'error') continue;
      if (uploadedKeysById.has(item.id)) continue;

      setItems((prev) =>
        prev.map((p) =>
          p.id === item.id ? { ...p, status: 'uploading', error: undefined } : p
        )
      );

      try {
        const presign = await presignR2ImageUpload(item.file);
        await uploadFileDirectToR2(presign.uploadUrl, item.file, presign.contentType);
        uploadedKeysById.set(item.id, presign.objectKey);
        setItems((prev) =>
          prev.map((p) =>
            p.id === item.id
              ? { ...p, status: 'uploaded', uploadedObjectKey: presign.objectKey, error: undefined }
              : p
          )
        );
      } catch (err) {
        uploadFailures += 1;
        const msg = err instanceof Error ? err.message : 'Failed to upload image to storage.';
        setItems((prev) =>
          prev.map((p) => (p.id === item.id ? { ...p, status: 'error', error: msg } : p))
        );
      }
    }

    setRunning(false);

    if (cancelRef.current) {
      onNotify?.('Upload paused. Already uploaded images stay ready in this batch.');
      return;
    }
    if (uploadFailures > 0 || uploadedKeysById.size < items.length) {
      setRunError(`${uploadFailures} image(s) failed to upload to storage. Retry failed before queueing.`);
      return;
    }

    // Step 2: Hand the entire batch to the backend queue in ONE call
    setEnqueuing(true);
    try {
      const enqueueItems = items.map((item, idx) => ({
        objectKey: uploadedKeysById.get(item.id) as string,
        fileName: item.file.name,
        message: item.caption.trim(),
        scheduledPublishTime: freshPlan.timestamps[idx],
      }));

      const res = await enqueuePhotoScheduleJob({
        fbUserId: selectedFbUserId,
        pageId: selectedPage.fbPageId,
        pageName: selectedPage.name,
        sealedToken: sealedTokens.get(selectedFbUserId),
        items: enqueueItems,
      });

      setServerJobs((prev) => [res.job, ...prev.filter((j) => j.jobId !== res.job.jobId)]);
      setCronConfigured(res.cronConfigured);
      setPersistentKeyConfigured(res.persistentKeyConfigured);
      setExpandedJobId(res.job.jobId);

      // Clear local draft queue once safely saved in R2 server queue
      setItems((prev) => {
        prev.forEach((it) => URL.revokeObjectURL(it.previewUrl));
        return [];
      });
      setCaptionFileName('');
      setCaptionFileCount(0);

      onNotify?.(
        `Queued ${enqueueItems.length} image(s) in R2 storage for ${selectedPage.name}. Starting schedule now...`
      );
      // Only trigger an immediate follow-up tick if items are still ready (serverless enqueue already processes item #1 inline)
      if (res.job.pendingCount > 0 && res.job.status === 'queued' && res.job.nextAttemptAt <= Date.now()) {
        runPhotoTick(res.job.jobId, { showBusy: true });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not queue batch on server.';
      setRunError(msg);
      if (err instanceof MetaTokenError && err.tokenIssue) {
        onOpenAccounts();
      }
    } finally {
      setEnqueuing(false);
    }
  };

  const canSchedule =
    !running &&
    !enqueuing &&
    Boolean(selectedPage?.fbPageId) &&
    hasToken &&
    items.length > 0 &&
    schedulePlan.timestamps.length >= items.length &&
    schedulePlan.overflowCount === 0;

  return (
    <div className="space-y-5 pb-32">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#0B1220]">
            Image Post
          </h1>
          <p className="mt-1 text-sm text-[#526075]">
            Pick one target Page first, bulk upload photos, attach optional line-by-line captions, and schedule everything in one click.
          </p>
        </div>
        {items.length > 0 && !running && (
          <button
            type="button"
            onClick={() => setPendingConfirm({ kind: 'clear_all' })}
            className="min-h-[36px] px-3 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#FEF2F2] hover:border-[#B91C1C]/30 hover:text-[#B91C1C] text-xs font-medium text-[#526075] inline-flex items-center gap-1.5 self-start sm:self-auto"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Clear batch</span>
          </button>
        )}
      </div>

      {/* Step 1: Target Page Selection (FIRST, before uploading!) */}
      <section className="rounded-xl border border-[#E2E8F0] bg-white p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span className="w-6 h-6 rounded-full bg-[#0B1220] text-white text-xs font-mono font-semibold flex items-center justify-center shrink-0 mt-0.5">
              1
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#0B1220]">
                Target Facebook Page
              </h2>
              <p className="text-xs text-[#64748B] mt-0.5">
                Every image in this batch will be scheduled to this single Page.
              </p>
            </div>
          </div>

          {pages.length === 0 ? (
            <button
              type="button"
              onClick={onOpenAccounts}
              className="min-h-[38px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white whitespace-nowrap shrink-0 self-start sm:self-auto"
            >
              Connect Account
            </button>
          ) : (
            <button
              type="button"
              disabled={running}
              onClick={() => setPickerOpen(true)}
              className={`min-h-[42px] px-3.5 rounded-lg border text-xs font-medium inline-flex items-center gap-2.5 transition-colors max-w-full self-start sm:self-auto disabled:opacity-60 ${
                selectedPage
                  ? 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#0B1220] hover:bg-[#DBEAFE]/60'
                  : 'border-[#1D4ED8] bg-[#1D4ED8] text-white hover:bg-[#1E40AF]'
              }`}
            >
              {selectedPage ? (
                <>
                  <PageAvatar
                    name={selectedPage.name}
                    pictureUrl={selectedPage.pictureUrl}
                    size="sm"
                    className="!w-5 !h-5 !text-[9px]"
                  />
                  <span className="font-semibold truncate max-w-[200px]">
                    {selectedPage.name}
                  </span>
                  <span className="text-[11px] text-[#1D4ED8] font-medium shrink-0">
                    Change
                  </span>
                </>
              ) : (
                <>
                  <Layers className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Select Target Page</span>
                  <ChevronRight className="w-4 h-4 shrink-0" aria-hidden="true" />
                </>
              )}
            </button>
          )}
        </div>

        {selectedPage && (
          <div className="mt-3 pt-3 border-t border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-[#526075]">
              Account: <strong className="text-[#0B1220]">{selectedAccount?.name ?? '—'}</strong>
              {selectedPage.category ? ` · ${selectedPage.category}` : ''}
            </span>
            {hasToken && selectedPage.fbPageId ? (
              <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Ready to schedule</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={onOpenAccounts}
                className="inline-flex items-center gap-1 font-medium text-[#B45309] hover:underline"
              >
                <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Reconnect token in Accounts</span>
              </button>
            )}
          </div>
        )}
      </section>

      {/* Step 2: Bulk Image Upload + Step 3: Optional Captions CSV/TXT */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Bulk Image Dropzone */}
        <section className="lg:col-span-7 rounded-xl border border-[#E2E8F0] bg-white p-4 sm:p-5 flex flex-col">
          <div className="flex items-start gap-3 mb-3">
            <span
              className={`w-6 h-6 rounded-full text-xs font-mono font-semibold flex items-center justify-center shrink-0 mt-0.5 ${
                selectedPage ? 'bg-[#0B1220] text-white' : 'bg-[#E2E8F0] text-[#64748B]'
              }`}
            >
              2
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[#0B1220]">
                Upload Bulk Images or ZIP
              </h2>
              <p className="text-xs text-[#64748B] mt-0.5">
                JPG, PNG, WebP, or a <strong className="text-[#334155]">.zip</strong> bundle (auto-detects images + CSV/TXT captions) · max {MAX_BATCH_IMAGES} images
              </p>
            </div>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp,.zip,application/zip,application/x-zip-compressed"
            multiple
            className="hidden"
            onChange={(e) => void addImageFiles(e.target.files)}
          />

          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              if (!selectedPage) setPickerOpen(true);
              else if (!running && !enqueuing && !zipExtracting) fileInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (!selectedPage) setPickerOpen(true);
                else if (!running && !enqueuing && !zipExtracting) fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (selectedPage && !running && !enqueuing && !zipExtracting) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`flex-1 min-h-[126px] rounded-xl border-2 border-dashed p-5 flex flex-col items-center justify-center text-center transition-colors cursor-pointer ${
              !selectedPage
                ? 'border-[#E2E8F0] bg-[#FAFBFD] text-[#94A3B8]'
                : dragging
                ? 'border-[#1D4ED8] bg-[#EFF6FF]'
                : 'border-[#CBD5E1] bg-[#F7F9FC] hover:border-[#1D4ED8] hover:bg-[#EFF6FF]/40'
            }`}
          >
            <div className="w-10 h-10 rounded-lg bg-[#EFF6FF] text-[#1D4ED8] flex items-center justify-center mb-2.5">
              {zipExtracting ? (
                <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
              ) : dragging ? (
                <FileArchive className="w-5 h-5" aria-hidden="true" />
              ) : (
                <ImagePlus className="w-5 h-5" aria-hidden="true" />
              )}
            </div>
            <p className="text-sm font-semibold text-[#0B1220]">
              {zipExtracting
                ? 'Extracting ZIP & detecting captions...'
                : !selectedPage
                ? 'Select a Target Page first'
                : items.length > 0
                ? 'Click or drop more images / ZIP'
                : 'Click or drop images or a ZIP file'}
            </p>
            <p className="mt-1 text-xs text-[#64748B]">
              {zipExtracting
                ? 'Reading images and matching CSV/TXT captions automatically'
                : items.length > 0
                ? `${items.length} / ${MAX_BATCH_IMAGES} images in queue`
                : 'ZIP supports subfolders, 1-line captions, or filename+caption CSV'}
            </p>
          </div>
        </section>

        {/* Optional Captions (.txt / .csv) */}
        <section className="lg:col-span-5 rounded-xl border border-[#E2E8F0] bg-white p-4 sm:p-5 flex flex-col">
          <div className="flex items-start justify-between gap-2 mb-3">
            <div className="flex items-start gap-3">
              <span className="w-6 h-6 rounded-full bg-[#EEF3F8] text-[#334155] text-xs font-mono font-semibold flex items-center justify-center shrink-0 mt-0.5">
                3
              </span>
              <div>
                <h2 className="text-sm font-semibold text-[#0B1220]">
                  Captions File <span className="text-xs font-normal text-[#64748B]">(Optional)</span>
                </h2>
                <p className="text-xs text-[#64748B] mt-0.5">
                  Upload a <code>.txt</code> or <code>.csv</code> file — 1 line per image caption.
                </p>
              </div>
            </div>
          </div>

          <input
            ref={captionInputRef}
            type="file"
            accept=".txt,.csv,text/plain,text/csv"
            className="hidden"
            onChange={(e) => void handleCaptionFileChange(e)}
          />

          <div className="flex-1 rounded-xl border border-[#E2E8F0] bg-[#FAFBFD] p-4 flex flex-col justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <FileSpreadsheet className="w-5 h-5 text-[#1D4ED8] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 text-xs">
                {captionFileName ? (
                  <>
                    <p className="font-semibold text-[#0B1220] truncate">
                      {captionFileName}
                    </p>
                    <p className="text-[#15803D] font-medium mt-0.5">
                      {captionFileCount} caption(s) loaded · 1 per line
                    </p>
                  </>
                ) : (
                  <p className="text-[#526075] leading-relaxed">
                    Line 1 applies to Image #1, Line 2 to Image #2, and so on. You can also edit any caption directly on the card.
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={running}
                onClick={() => captionInputRef.current?.click()}
                className="min-h-[36px] px-3.5 rounded-lg border border-[#DCE3EC] bg-white hover:bg-[#F1F5F9] text-xs font-semibold text-[#0B1220] inline-flex items-center gap-1.5 disabled:opacity-60"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{captionFileName ? 'Replace file' : 'Upload .txt / .csv'}</span>
              </button>
              {items.some((i) => i.caption.trim().length > 0) && !running && (
                <button
                  type="button"
                  onClick={() => setPendingConfirm({ kind: 'clear_captions' })}
                  className="min-h-[36px] px-3 rounded-lg text-xs font-medium text-[#64748B] hover:text-[#B91C1C]"
                >
                  Clear captions
                </button>
              )}
            </div>
          </div>
        </section>
      </div>

      {uploadNotice && (
        <div
          role="status"
          className="rounded-lg border border-[#F59E0B]/30 bg-[#FFFBEB] px-4 py-2.5 text-xs text-[#92400E] flex items-center justify-between gap-3"
        >
          <span>{uploadNotice}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setUploadNotice('')}
            className="text-[#92400E]/70 hover:text-[#92400E]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Step 4: Master Scheduler (1-Click All Schedule) */}
      <section className="rounded-xl border border-[#E2E8F0] bg-white p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-start gap-3">
            <span className="w-6 h-6 rounded-full bg-[#1D4ED8] text-white text-xs font-mono font-semibold flex items-center justify-center shrink-0 mt-0.5">
              4
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[#0B1220] inline-flex items-center gap-1.5">
                <CalendarClock className="w-4 h-4 text-[#1D4ED8]" aria-hidden="true" />
                <span>Master Scheduler</span>
              </h2>
              <p className="text-xs text-[#64748B] mt-0.5">
                Configure start date, posts per day, and exact posting times. Timezone: <span className="font-mono text-[#334155]">{timezone}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={handleApplyPreset}
            className="min-h-[32px] px-3 rounded-lg border border-[#E2E8F0] bg-[#F7F9FC] hover:bg-[#EEF3F8] text-xs font-medium text-[#334155] self-start sm:self-auto disabled:opacity-50"
          >
            Auto-spread times
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label htmlFor="img-sched-start" className="block text-xs font-medium text-[#334155] mb-1.5">
              Start date
            </label>
            <input
              id="img-sched-start"
              type="date"
              disabled={running}
              min={getTodayDateString()}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full min-h-[38px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-3 text-sm font-mono text-[#0B1220] focus:bg-white focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="img-posts-per-day" className="block text-xs font-medium text-[#334155] mb-1.5">
              Posts per day
            </label>
            <CustomSelect
              id="img-posts-per-day"
              value={String(postsPerDay)}
              disabled={running}
              onChange={(val) => handlePostsPerDayChange(Number(val))}
              options={Array.from({ length: 12 }, (_, i) => ({
                value: String(i + 1),
                label: `${i + 1} ${i === 0 ? 'post' : 'posts'} / day`,
              }))}
            />
          </div>

          <div className="sm:col-span-2 flex flex-col justify-end rounded-lg bg-[#FAFBFD] border border-[#E2E8F0] px-3.5 py-2 text-xs text-[#526075]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Estimated span:{' '}
                <strong className="font-mono text-[#0B1220]">
                  {stats.firstTs && stats.lastTs
                    ? `${Math.max(1, Math.ceil(items.length / postsPerDay))} day(s)`
                    : '—'}
                </strong>
              </span>
              {stats.firstTs && stats.lastTs && (
                <span className="font-mono text-[11px] text-[#334155]">
                  {formatScheduleSlot(stats.firstTs)} → {formatScheduleSlot(stats.lastTs)}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Dynamic Time Slots (1 input per post/day!) */}
        <div className="pt-2 border-t border-[#E2E8F0]">
          <p className="text-xs font-medium text-[#334155] mb-2.5">
            Daily posting times ({postsPerDay} slot{postsPerDay > 1 ? 's' : ''})
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2.5">
            {timeSlots.map((slot, idx) => (
              <div
                key={idx}
                className="rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 py-1.5 flex items-center justify-between gap-2"
              >
                <span className="text-[11px] font-mono text-[#64748B] shrink-0">
                  #{idx + 1}
                </span>
                <input
                  type="time"
                  disabled={running || enqueuing}
                  aria-label={`Posting time slot ${idx + 1}`}
                  value={slot}
                  onChange={(e) => handleTimeSlotChange(idx, e.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs font-mono font-semibold text-[#0B1220] text-right focus:outline-none disabled:opacity-60"
                />
              </div>
            ))}
          </div>
        </div>

        {/* Smart Scheduler Warnings */}
        {schedulePlan.movedToOneHour > 0 && (
          <div className="rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] px-3.5 py-2 text-xs text-[#1E3A8A] flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {schedulePlan.movedToOneHour} post(s) on {startDate} were in the past or under 10 minutes away, so they were set to <strong>1 hour from upload</strong>
              {schedulePlan.movedToOneHour > 1 ? ' (spaced 5 min apart).' : '.'}
            </span>
          </div>
        )}

        {hasDuplicateSlots && (
          <div className="rounded-lg border border-[#F59E0B]/35 bg-[#FFFBEB] px-3.5 py-2 text-xs text-[#92400E] flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Two or more daily time slots share the exact same time. Adjust them so posts don’t collide.</span>
          </div>
        )}

        {schedulePlan.overflowCount > 0 && (
          <div
            role="alert"
            className="rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3.5 py-2 text-xs text-[#B91C1C] flex items-center gap-2"
          >
            <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {schedulePlan.overflowCount} image(s) fall beyond Facebook’s 29-day API scheduling limit. Increase posts per day or schedule fewer images at once.
            </span>
          </div>
        )}

        {runError && (
          <div
            role="alert"
            className="rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#B91C1C]"
          >
            {runError}
          </div>
        )}
      </section>

      {/* Queued Local Images Grid / Preview */}
      {items.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#0B1220]">
              Ready to Upload ({items.length})
            </h2>
            <span className="text-xs font-mono text-[#64748B] tabular-nums">
              {stats.uploaded} uploaded · {stats.pending} pending
              {stats.failed > 0 ? ` · ${stats.failed} failed` : ''}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {items.map((item, idx) => {
              const plannedUnix = plannedTimeById.get(item.id);
              const isLocked = running || enqueuing;
              const isOverflow =
                plannedUnix !== undefined &&
                plannedUnix * 1000 > nowTick + MAX_SCHEDULE_AHEAD_MS;

              return (
                <article
                  key={item.id}
                  className={`rounded-xl border bg-white overflow-hidden transition-colors flex items-stretch ${
                    item.status === 'uploaded'
                      ? 'border-[#15803D]/35'
                      : item.status === 'error' || isOverflow
                      ? 'border-[#B91C1C]/35'
                      : 'border-[#E2E8F0]'
                  }`}
                >
                  {/* Full-height left image preview */}
                  <div className="relative w-[112px] sm:w-[126px] shrink-0 bg-[#0B1220]/5 border-r border-[#E2E8F0] overflow-hidden">
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="absolute inset-0 w-full h-full object-cover"
                    />
                    <span className="absolute top-2 left-2 text-[10px] font-mono font-semibold text-white bg-[#0B1220]/65 backdrop-blur-[2px] px-1.5 py-0.5 rounded-md">
                      #{idx + 1}
                    </span>
                    <span className="absolute bottom-2 left-2 text-[10px] font-mono text-white/95 bg-[#0B1220]/55 backdrop-blur-[2px] px-1.5 py-0.5 rounded">
                      {formatFileSize(item.file.size)}
                    </span>
                  </div>

                  {/* Right content */}
                  <div className="min-w-0 flex-1 p-3 flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#0B1220] truncate">
                          {item.file.name}
                        </p>
                        {plannedUnix !== undefined && (
                          <p
                            className={`mt-0.5 text-[11px] font-mono font-medium inline-flex items-center gap-1 ${
                              item.status === 'uploaded'
                                ? 'text-[#15803D]'
                                : isOverflow
                                ? 'text-[#B91C1C]'
                                : 'text-[#1D4ED8]'
                            }`}
                          >
                            <CalendarClock className="w-3 h-3 shrink-0" aria-hidden="true" />
                            <span className="truncate">
                              {formatScheduleSlot(plannedUnix)}
                              {schedulePlan.movedFlags[idx] ? ' (+1 hr)' : ''}
                            </span>
                          </p>
                        )}
                      </div>

                      {!isLocked && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => handleMoveItem(idx, -1)}
                            aria-label="Move up"
                            className="w-6 h-6 rounded inline-flex items-center justify-center text-[#94A3B8] hover:text-[#0B1220] hover:bg-[#F1F5F9] disabled:opacity-30"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === items.length - 1}
                            onClick={() => handleMoveItem(idx, 1)}
                            aria-label="Move down"
                            className="w-6 h-6 rounded inline-flex items-center justify-center text-[#94A3B8] hover:text-[#0B1220] hover:bg-[#F1F5F9] disabled:opacity-30"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setPendingConfirm({
                                kind: 'remove_one',
                                id: item.id,
                                fileName: item.file.name,
                              })
                            }
                            aria-label={`Remove ${item.file.name}`}
                            className="w-6 h-6 rounded inline-flex items-center justify-center text-[#94A3B8] hover:text-[#B91C1C] hover:bg-[#FEF2F2]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    <textarea
                      rows={2}
                      maxLength={2200}
                      disabled={isLocked}
                      value={item.caption}
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((p) =>
                            p.id === item.id ? { ...p, caption: e.target.value } : p
                          )
                        )
                      }
                      placeholder="Optional caption for this photo..."
                      className="w-full rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] px-2.5 py-1.5 text-xs text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none resize-none min-h-[54px] disabled:opacity-65"
                    />

                    {/* Per-item live status footer */}
                    <div className="mt-auto flex items-center justify-between gap-2 text-[11px]">
                      {item.status === 'pending' && (
                        <span className="text-[#64748B]">Min 10 min lead time enforced</span>
                      )}
                      {item.status === 'uploading' && (
                        <span className="inline-flex items-center gap-1 font-medium text-[#1D4ED8]">
                          <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                          <span>Saving to R2 storage...</span>
                        </span>
                      )}
                      {item.status === 'uploaded' && (
                        <span className="inline-flex items-center gap-1 font-semibold text-[#15803D]">
                          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Stored — ready for backend queue</span>
                        </span>
                      )}
                      {item.status === 'error' && (
                        <span className="inline-flex items-center gap-1 font-medium text-[#B91C1C] truncate">
                          <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">{item.error || 'Upload failed'}</span>
                        </span>
                      )}
                      <span className="font-mono text-[#94A3B8] tabular-nums shrink-0">
                        {item.caption.length}/2200
                      </span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Backend Queue Jobs (persisted in R2, drained slowly & cleaned automatically) */}
      <section className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[#0B1220] inline-flex items-center gap-1.5">
              <CloudUpload className="w-4 h-4 text-[#1D4ED8]" aria-hidden="true" />
              <span>Backend Schedule Queue</span>
            </h2>
            <p className="text-xs text-[#64748B] mt-0.5">
              Images stay safely in storage until Facebook confirms each scheduled post, then auto-delete.
            </p>
          </div>
          <button
            type="button"
            disabled={jobsLoading}
            onClick={() => void loadServerJobs(false)}
            className="min-h-[34px] px-3 rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] hover:bg-[#EEF3F8] text-xs font-medium text-[#334155] inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${jobsLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>

        {!persistentKeyConfigured && (
          <div className="mx-4 mt-3 rounded-lg border border-[#D97706]/45 bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E]">
            <strong>Action required on Vercel:</strong> Set <code className="font-mono font-semibold">TOKEN_ENCRYPTION_KEY</code> in your server environment variables and redeploy. Without it, serverless instances cannot decrypt queued Page tokens and jobs will stall in queue.
          </div>
        )}

        {!cronConfigured && serverJobs.some((j) => j.pendingCount > 0) && (
          <div className="mx-4 mt-3 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] px-3.5 py-2 text-xs text-[#1E3A8A]">
            Auto-processing runs in the background while the Node server is up or this tab stays open. On Vercel Serverless, set <code className="font-mono">CRON_SECRET</code> and ping <code className="font-mono">/api/cron/photo-queue</code> every 1–2 min so jobs also drain with your browser closed.
          </div>
        )}

        {jobsError && (
          <div className="mx-4 mt-3 rounded-lg border border-[#B91C1C]/25 bg-[#FEF2F2] px-3.5 py-2 text-xs text-[#B91C1C]">
            {jobsError}
          </div>
        )}

        {serverJobs.length === 0 ? (
          <div className="px-5 py-8 text-center">
            <p className="text-xs font-medium text-[#334155]">No background jobs yet</p>
            <p className="mt-1 text-xs text-[#64748B]">
              Upload images above and click Schedule All to hand them over to the backend queue.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {serverJobs.map((job) => {
              const isExpanded = expandedJobId === job.jobId;
              const pct =
                job.totalCount > 0
                  ? Math.round(((job.scheduledCount + job.errorCount) / job.totalCount) * 100)
                  : 0;
              const isWaitingBackoff =
                job.status === 'rate_limited' && job.nextAttemptAt > nowTick;
              const isFinished =
                job.status === 'completed' || job.status === 'completed_with_errors';

              return (
                <div key={job.jobId} className="p-4 sm:px-5 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-[#0B1220] truncate">
                          {job.pageName}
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
                          {(job.status === 'queued' || job.status === 'processing') && (
                            <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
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
                            {job.status === 'queued'
                              ? 'Queued in backend'
                              : job.status === 'processing'
                              ? (job.processingUntil ?? 0) > nowTick
                                ? 'Sending to Facebook...'
                                : 'Stalled run detected · retrying...'
                              : job.status === 'rate_limited'
                              ? isWaitingBackoff
                                ? `Rate-limit pause · retrying in ${formatRelativeWait(job.nextAttemptAt, nowTick)}`
                                : 'Retrying automatically...'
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
                        {job.pendingCount > 0 ? ` · ${job.pendingCount} stored in R2` : ''}
                        {job.errorCount > 0 ? ` · ${job.errorCount} failed` : ''}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {job.status === 'needs_token' && (
                        <button
                          type="button"
                          disabled={busyJobId === job.jobId}
                          onClick={() => void handleResumeJobWithToken(job)}
                          className="min-h-[32px] px-3 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" aria-hidden="true" />
                          <span>Resume</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setExpandedJobId(isExpanded ? null : job.jobId)}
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
                        disabled={busyJobId === job.jobId}
                        aria-label={isFinished ? 'Remove job log' : 'Cancel job'}
                        onClick={() =>
                          setPendingConfirm({
                            kind: 'delete_job',
                            jobId: job.jobId,
                            pageName: job.pageName,
                            pendingCount: job.pendingCount,
                          })
                        }
                        className="min-h-[32px] w-8 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#FEF2F2] hover:border-[#B91C1C]/30 hover:text-[#B91C1C] text-[#64748B] inline-flex items-center justify-center disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* Thin progress bar */}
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
                    <div className="pt-2 space-y-1.5 max-h-[260px] overflow-y-auto pr-1">
                      {job.items.map((it, idx) => (
                        <div
                          key={it.id}
                          className="rounded-lg border border-[#E2E8F0] bg-[#FAFBFD] px-3 py-2 flex items-center justify-between gap-3 text-[11px]"
                        >
                          <div className="min-w-0">
                            <p className="font-medium text-[#0B1220] truncate">
                              #{idx + 1} · {it.fileName}
                            </p>
                            <p className="font-mono text-[#64748B] truncate">
                              {formatScheduleSlot(it.scheduledPublishTime)}
                              {it.adjustedFrom ? ' (moved to +1 hr)' : ''}
                            </p>
                            {it.error && (
                              <p className="text-[#B91C1C] truncate mt-0.5">{it.error}</p>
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

      {/* Sticky Bottom 1-Click Master Schedule Bar */}
      <div className="fixed bottom-3 left-3 right-3 lg:left-[268px] lg:right-6 z-30">
        <div className="max-w-[1160px] mx-auto rounded-2xl border border-[#DCE3EC] bg-white/95 backdrop-blur-md shadow-[0_12px_32px_rgba(11,18,32,0.12)] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-xs">
            <p className="font-semibold text-[#0B1220] truncate">
              {selectedPage ? selectedPage.name : 'No target Page selected'}
            </p>
            <p className="text-[#64748B] font-mono tabular-nums truncate">
              {items.length} image(s) · {postsPerDay}/day · Min 10 min · Auto rate-limit queue
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {running || enqueuing ? (
              <button
                type="button"
                disabled={enqueuing}
                onClick={() => setPendingConfirm({ kind: 'cancel_run' })}
                className="min-h-[40px] px-4 rounded-xl border border-[#B91C1C]/35 bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] inline-flex items-center gap-1.5 disabled:opacity-60"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                <span>{enqueuing ? 'Saving queue...' : 'Pause upload'}</span>
              </button>
            ) : (
              <>
                {stats.failed > 0 && (
                  <button
                    type="button"
                    onClick={() => void runMasterSchedule(true)}
                    className="min-h-[40px] px-3.5 rounded-xl border border-[#B91C1C]/30 bg-white hover:bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] inline-flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Retry failed ({stats.failed})</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canSchedule}
                  onClick={() => void runMasterSchedule(false)}
                  className="min-h-[40px] px-5 rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white inline-flex items-center gap-2 transition-colors disabled:opacity-50"
                >
                  <CalendarClock className="w-4 h-4" aria-hidden="true" />
                  <span>
                    {items.length > 0
                      ? `Schedule All ${items.length} Posts`
                      : 'Schedule All Posts'}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Single-Select Page Picker Modal */}
      <PagePickerModal
        open={pickerOpen}
        title="Select Target Page"
        subtitle="Choose the single Page where all images in this batch will be scheduled."
        pages={pages}
        accountById={accountById}
        readyTokenHints={readyTokenHints}
        sealedTokens={sealedTokens}
        initialSelectedIds={selectedPageId ? [selectedPageId] : []}
        showApplyToAll={false}
        singleSelect={true}
        onClose={() => setPickerOpen(false)}
        onSave={(ids) => {
          if (ids[0]) setSelectedPageId(ids[0]);
          setPickerOpen(false);
        }}
      />

      {/* Confirm Destructive Actions */}
      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={
          pendingConfirm?.kind === 'clear_all'
            ? 'Clear all queued images?'
            : pendingConfirm?.kind === 'clear_captions'
            ? 'Clear all captions?'
            : pendingConfirm?.kind === 'cancel_run'
            ? 'Pause uploading remaining images?'
            : pendingConfirm?.kind === 'delete_job'
            ? pendingConfirm.pendingCount > 0
              ? 'Cancel background job?'
              : 'Remove completed job log?'
            : 'Remove this image?'
        }
        description={
          pendingConfirm?.kind === 'clear_all'
            ? 'This removes every image currently waiting in the local upload list. Background jobs already sent to the server are unaffected.'
            : pendingConfirm?.kind === 'clear_captions'
            ? 'This clears captions for all images in the current upload list.'
            : pendingConfirm?.kind === 'cancel_run'
            ? 'Images already uploaded to storage stay ready so you can resume and queue them.'
            : pendingConfirm?.kind === 'delete_job'
            ? pendingConfirm.pendingCount > 0
              ? `Cancel remaining ${pendingConfirm.pendingCount} pending image(s) for ${pendingConfirm.pageName} and delete them from storage? Posts already scheduled on Facebook stay intact.`
              : `Remove this job record for ${pendingConfirm.pageName}? Posts already scheduled on Facebook are unaffected.`
            : `Remove "${pendingConfirm?.fileName ?? ''}" from this batch?`
        }
        confirmLabel={
          pendingConfirm?.kind === 'cancel_run'
            ? 'Pause upload'
            : pendingConfirm?.kind === 'delete_job' && pendingConfirm.pendingCount > 0
            ? 'Cancel & clean'
            : 'Confirm'
        }
        tone={pendingConfirm?.kind === 'cancel_run' ? 'warning' : 'danger'}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={handleConfirmAction}
      />
    </div>
  );
}
