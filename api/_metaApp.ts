import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const FETCH_TIMEOUT_MS = 10_000;
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const REEL_UPLOAD_TIMEOUT_MS = IS_SERVERLESS ? 28_000 : 120_000;
const MAX_REEL_BYTES = 500 * 1024 * 1024; // 500 MB legacy chunked limit
const MAX_CHUNK_BYTES = 4 * 1024 * 1024 + 256 * 1024; // ~4.25 MB max per chunk request
const MAX_R2_VIDEO_BYTES = 1024 * 1024 * 1024; // 1 GB direct Cloudflare R2 upload limit
const MAX_R2_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per scheduled image
const MAX_PHOTO_JOB_ITEMS = 100;
const PHOTO_JOB_PREFIX = 'photo-jobs/';
const PHOTO_JOB_TTL_MS = 14 * 24 * 60 * 60 * 1000; // Auto-clean finished manifests after 14 days
const PHOTO_JOB_LEASE_MS = IS_SERVERLESS ? 40 * 1000 : 90 * 1000; // Lease to prevent concurrent double-processing
const PHOTO_JOB_SPACING_MS = 1500; // Gentle spacing between Graph API calls
const PHOTO_JOB_MAX_ATTEMPTS = 12;
const REEL_JOB_PREFIX = 'reel-jobs/';
const REEL_QUEUE_MEDIA_PREFIX = 'reel-queue-media/';
const MAX_REEL_JOB_ITEMS = 100;
const REEL_JOB_TTL_MS = 14 * 24 * 60 * 60 * 1000; // Auto-clean finished manifests after 14 days
const REEL_JOB_LEASE_MS = IS_SERVERLESS ? 50 * 1000 : 3 * 60 * 1000; // Always shorter than Vercel 60s maxDuration
const REEL_JOB_MAX_ATTEMPTS = 24; // Patiently waits across 1-2+ days of Meta rate limits
const REEL_COOLDOWN_DIFF_PAGE_MIN_MS = 3 * 60 * 1000; // 3-5 min between different Pages
const REEL_COOLDOWN_DIFF_PAGE_MAX_MS = 5 * 60 * 1000;
const REEL_COOLDOWN_SAME_PAGE_MIN_MS = 10 * 60 * 1000; // 10-15 min between same Page
const REEL_COOLDOWN_SAME_PAGE_MAX_MS = 15 * 60 * 1000;
const REEL_BACKOFF_MINUTES = [15, 30, 60, 120, 240, 360, 720]; // Up to 12h per retry
const R2_PRESIGN_PUT_EXPIRES_SEC = 15 * 60; // 15 min for browser upload
const R2_PRESIGN_GET_EXPIRES_SEC = 60 * 60; // 60 min for Meta video ingestion
const REEL_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_REEL_SESSIONS = 50;
const ACCOUNT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours in-memory session
const MAX_CACHED_ACCOUNTS = 200;
const MAX_PAGES_TO_FETCH = 200;
const INSIGHTS_CONCURRENCY = 8;
const MAX_INSIGHTS_PAGES = 100;

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicBaseUrl: string | null;
}

function getR2Status(): { config: R2Config | null; missing: string[] } {
  const accountId = process.env.R2_ACCOUNT_ID?.trim() || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const bucketName = process.env.R2_BUCKET_NAME?.trim() || '';
  const rawPublicBase = process.env.R2_PUBLIC_BASE_URL?.trim() || '';

  const missing: string[] = [];
  if (!accountId || !/^[a-zA-Z0-9_-]{8,64}$/.test(accountId)) {
    missing.push('R2_ACCOUNT_ID');
  }
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!bucketName || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucketName)) {
    missing.push('R2_BUCKET_NAME');
  }

  if (missing.length > 0) {
    return { config: null, missing };
  }

  let publicBaseUrl: string | null = null;
  if (rawPublicBase) {
    try {
      const parsed = new URL(rawPublicBase);
      if (parsed.protocol === 'https:') {
        publicBaseUrl = parsed.toString().replace(/\/+$/, '');
      }
    } catch {
      publicBaseUrl = null;
    }
  }

  return {
    config: { accountId, accessKeyId, secretAccessKey, bucketName, publicBaseUrl },
    missing: [],
  };
}

let cachedR2Key = '';
let cachedR2Client: S3Client | null = null;

function getR2Client(config: R2Config): S3Client {
  const key = `${config.accountId}:${config.accessKeyId}:${config.secretAccessKey}`;
  if (cachedR2Client && cachedR2Key === key) {
    return cachedR2Client;
  }
  // Disable automatic CRC32 request checksum headers so browser presigned PUT uploads
  // to Cloudflare R2 do not fail with SignatureDoesNotMatch / CORS errors.
  cachedR2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  cachedR2Key = key;
  return cachedR2Client;
}

function getSafeVideoExtension(fileName: string, contentType: string): string {
  const match = fileName.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  if (match && ['mp4', 'mov', 'm4v', 'webm'].includes(match[1])) {
    return match[1];
  }
  if (contentType === 'video/quicktime') return 'mov';
  if (contentType === 'video/webm') return 'webm';
  return 'mp4';
}

function getSafeImageExtension(fileName: string, contentType: string): string {
  const match = fileName.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  if (match && ['jpg', 'jpeg', 'png', 'webp'].includes(match[1])) {
    return match[1] === 'jpeg' ? 'jpg' : match[1];
  }
  if (contentType === 'image/png') return 'png';
  if (contentType === 'image/webp') return 'webp';
  return 'jpg';
}

function getSafeImageMimeType(rawType: string): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  const t = rawType.trim().toLowerCase();
  if (t === 'image/jpeg' || t === 'image/jpg') return 'image/jpeg';
  if (t === 'image/png') return 'image/png';
  if (t === 'image/webp') return 'image/webp';
  return null;
}

function isSafeR2ObjectKey(
  uid: string,
  rawKey: unknown,
  allowedPrefix?: 'reels' | 'images' | 'reel-queue-media'
): string | null {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (trimmed.length > 240) return null;
  if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('?')) {
    return null;
  }
  const prefixes: ('reels' | 'images' | 'reel-queue-media')[] = allowedPrefix
    ? [allowedPrefix]
    : ['reels', 'images'];
  const matchedPrefix = prefixes.find((p) => trimmed.startsWith(`${p}/${uid}/`));
  if (!matchedPrefix) return null;
  if (!/^(reels|images|reel-queue-media)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function encodeObjectKeyPath(objectKey: string): string {
  return objectKey.split('/').map(encodeURIComponent).join('/');
}

// Server-only AES-256-GCM key for sealing Meta tokens & short-lived Reel sessions.
// Set TOKEN_ENCRYPTION_KEY in Secrets / Vercel Environment Variables for persistent decryption across restarts & serverless instances.
const RAW_TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY?.trim() || '';
const HAS_PERSISTENT_ENCRYPTION_KEY = RAW_TOKEN_ENCRYPTION_KEY.length > 0;
const TOKEN_SEAL_KEY = HAS_PERSISTENT_ENCRYPTION_KEY
  ? crypto.createHash('sha256').update(RAW_TOKEN_ENCRYPTION_KEY).digest()
  : crypto.randomBytes(32);

if (!HAS_PERSISTENT_ENCRYPTION_KEY) {
  console.warn(
    'TOKEN_ENCRYPTION_KEY is not set; using an ephemeral in-memory key for this run. Set TOKEN_ENCRYPTION_KEY in Secrets / Vercel Env Vars for persistent token decryption across restarts.'
  );
}

function sealWithAad(aad: string, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TOKEN_SEAL_KEY, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function unsealWithAad(aad: string, sealed: unknown, maxLen = 4096): string | null {
  if (typeof sealed !== 'string') return null;
  const trimmed = sealed.trim();
  if (trimmed.length < 20 || trimmed.length > maxLen) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', TOKEN_SEAL_KEY, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

function sealMetaToken(uid: string, fbUserId: string, accessToken: string): string {
  return sealWithAad(`${uid}:${fbUserId}`, accessToken);
}

function unsealMetaToken(
  uid: string,
  fbUserId: string,
  sealedToken: unknown
): string | null {
  const decrypted = unsealWithAad(`${uid}:${fbUserId}`, sealedToken, 4096);
  return decrypted ? validateAccessTokenInput(decrypted) : null;
}

function isMetaTokenIssueCode(code?: number): boolean {
  return code === 190 || code === 10 || code === 200;
}

// Load ONLY projectId for stateless verifyIdToken() (no IAM required).
function loadFirebaseProjectId(): string {
  const envProjectId =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.VITE_FIREBASE_PROJECT_ID?.trim() ||
    '';
  if (envProjectId) {
    return envProjectId;
  }

  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(__dirname, 'firebase-applet-config.json'),
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
    path.resolve(__dirname, '..', '..', 'firebase-applet-config.json'),
  ];
  for (const target of candidates) {
    if (fs.existsSync(target)) {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf-8')) as {
        projectId?: string;
      };
      if (parsed.projectId) {
        return parsed.projectId;
      }
    }
  }
  throw new Error(
    'Missing Firebase projectId. Set FIREBASE_PROJECT_ID in environment variables or include firebase-applet-config.json.'
  );
}

interface FirebaseJwk extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let cachedFirebaseJwks = new Map<string, crypto.KeyObject>();
let cachedFirebaseJwksExpiresAt = 0;

async function getFirebasePublicKey(kid: string, forceRefresh = false): Promise<crypto.KeyObject | null> {
  if (!forceRefresh && Date.now() < cachedFirebaseJwksExpiresAt) {
    const hit = cachedFirebaseJwks.get(kid);
    if (hit) return hit;
  }

  const res = await fetch(FIREBASE_JWKS_URL, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase signing keys (status ${res.status}).`);
  }

  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Math.min(86400, Number(maxAgeMatch[1]))) : 3600;

  const payload = (await res.json()) as { keys?: FirebaseJwk[] };
  const nextMap = new Map<string, crypto.KeyObject>();
  if (Array.isArray(payload.keys)) {
    for (const jwk of payload.keys) {
      if (jwk && typeof jwk.kid === 'string' && jwk.kty === 'RSA') {
        try {
          nextMap.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // Skip invalid JWK entry
        }
      }
    }
  }

  cachedFirebaseJwks = nextMap;
  cachedFirebaseJwksExpiresAt = Date.now() + maxAgeSec * 1000;
  return nextMap.get(kid) ?? null;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function verifyFirebaseIdToken(
  idToken: string
): Promise<{ uid: string; email?: string }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed token.');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    throw new Error('Malformed token.');
  }

  const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported token header.');
  }

  const payload = decodeBase64UrlJson<{
    aud?: unknown;
    iss?: unknown;
    sub?: unknown;
    exp?: unknown;
    iat?: unknown;
    auth_time?: unknown;
    email?: unknown;
  }>(payloadB64);
  if (!payload) {
    throw new Error('Malformed token payload.');
  }

  const projectId = loadFirebaseProjectId();
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) {
    throw new Error('Invalid token audience.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Invalid token issuer.');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length < 1 || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= now) {
    throw new Error('Token expired.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > now + 60) {
    throw new Error('Invalid token issued-at time.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > now + 60) {
    throw new Error('Invalid token auth time.');
  }

  let publicKey = await getFirebasePublicKey(header.kid, false);
  if (!publicKey) {
    publicKey = await getFirebasePublicKey(header.kid, true);
  }
  if (!publicKey) {
    throw new Error('Unknown signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const sigBuffer = Buffer.from(signatureB64, 'base64url');
  if (!verifier.verify(publicKey, sigBuffer)) {
    throw new Error('Invalid token signature.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
  };
}

interface AuthenticatedRequest extends Request {
  uid?: string;
  userEmail?: string;
}

interface GraphErrorPayload {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    type?: string;
  };
}

interface GraphAccountItem {
  id: string;
  name: string;
  category?: string;
  username?: string;
  fan_count?: number;
  followers_count?: number;
  is_published?: boolean;
  access_token?: string;
  picture?: { data?: { url?: string } };
}

interface ReelUploadSession {
  uid: string;
  pageId: string;
  pageName: string;
  pageAccessToken: string;
  videoId: string;
  uploadUrl: string;
  uploaded: boolean;
  expiresAt: number;
}

function maskTokenHint(token: string): string {
  const trimmed = token.trim();
  const tail = trimmed.slice(-4);
  return `••••${tail}`;
}

function validateAccessTokenInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 20 || trimmed.length > 2048) return null;
  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

function formatMetaErrorMessage(payload: GraphErrorPayload | null, status: number): string {
  const err = payload?.error;
  if (err?.code === 190) {
    return 'This Facebook access token is invalid or has expired. Generate a fresh token and try again.';
  }
  if (err?.code === 10 || err?.code === 200) {
    return 'This token is missing required Facebook permissions (e.g. pages_show_list).';
  }
  if (err?.code === 4 || err?.code === 17 || err?.code === 32) {
    return 'Meta API rate limit reached. Please wait a minute and try again.';
  }
  if (err?.message && typeof err.message === 'string') {
    return err.message.slice(0, 220);
  }
  return `Facebook Graph API returned status ${status}.`;
}

async function fetchGraphJson<T>(
  endpointPath: string,
  bearerToken: string
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; code?: number }> {
  const url = `${GRAPH_BASE}${endpointPath}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (!res.ok) {
      const errPayload = body as GraphErrorPayload | null;
      return {
        ok: false,
        status: res.status,
        code: errPayload?.error?.code,
        message: formatMetaErrorMessage(errPayload, res.status),
      };
    }

    return { ok: true, data: body as T };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    return {
      ok: false,
      status: 504,
      message: isTimeout
        ? 'Timed out while contacting Facebook Graph API.'
        : 'Network error while contacting Facebook Graph API.',
    };
  }
}

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const idToken = header.slice('Bearer '.length).trim();
  if (!idToken) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  try {
    const decoded = await verifyFirebaseIdToken(idToken);
    req.uid = decoded.uid;
    req.userEmail = decoded.email;
    next();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Missing Firebase projectId')) {
      res.status(500).json({ error: msg });
      return;
    }
    res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
  }
}

interface InsightMetricEntry {
  name?: string;
  values?: { value?: number | Record<string, number> | null }[];
}

interface InsightsListResponse {
  data?: InsightMetricEntry[];
}

function extractLatestInsightNumber(entry: InsightMetricEntry | undefined): number | null {
  if (!entry || !Array.isArray(entry.values)) return null;
  for (let i = entry.values.length - 1; i >= 0; i--) {
    const val = entry.values[i]?.value;
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Math.max(0, Math.round(val));
    }
  }
  return null;
}

async function fetchSinglePageInsight(
  pageId: string,
  metric: string,
  pageToken: string
): Promise<{ ok: true; value: number | null } | { ok: false; code?: number }> {
  const res = await fetchGraphJson<InsightsListResponse>(
    `/${encodeURIComponent(pageId)}/insights?metric=${encodeURIComponent(metric)}&period=days_28`,
    pageToken
  );
  if (!res.ok) return { ok: false, code: res.code };
  const entry = Array.isArray(res.data.data)
    ? res.data.data.find((m) => m.name === metric)
    : undefined;
  return { ok: true, value: extractLatestInsightNumber(entry) };
}

async function fetchPageOptionalMetrics(
  pageId: string,
  pageToken: string
): Promise<{
  reach30d: number;
  views30d: number;
  reelsCount: number;
  engagementRate: number;
  insightsWarning: boolean;
}> {
  let reach: number | null = null;
  let views: number | null = null;
  let engagedUsers: number | null = null;
  let reelsCount = 0;
  let insightsWarning = false;

  // Query Meta's current unified Media View metrics first (deprecated page_impressions_unique
  // is rejected across all API versions since June 2026 and breaks batched requests).
  const modernRes = await fetchGraphJson<InsightsListResponse>(
    `/${encodeURIComponent(pageId)}/insights?metric=page_media_view,page_total_media_view_unique&period=days_28`,
    pageToken
  );

  if (modernRes.ok && Array.isArray(modernRes.data.data)) {
    for (const metric of modernRes.data.data) {
      const numeric = extractLatestInsightNumber(metric);
      if (metric.name === 'page_total_media_view_unique' && numeric !== null) {
        reach = numeric;
      }
      if (metric.name === 'page_media_view' && numeric !== null) {
        views = numeric;
      }
    }
  } else {
    // Fallback independently so one unsupported metric never zeros out the other.
    const [uniqueRes, mediaViewRes] = await Promise.all([
      fetchSinglePageInsight(pageId, 'page_total_media_view_unique', pageToken),
      fetchSinglePageInsight(pageId, 'page_media_view', pageToken),
    ]);
    if (uniqueRes.ok && uniqueRes.value !== null) reach = uniqueRes.value;
    if (mediaViewRes.ok && mediaViewRes.value !== null) views = mediaViewRes.value;
    if (!uniqueRes.ok && !mediaViewRes.ok) {
      insightsWarning = true;
    }
  }

  // Secondary fallbacks only if the modern metric was unavailable
  if (reach === null) {
    const legacyReach = await fetchSinglePageInsight(pageId, 'page_impressions_unique', pageToken);
    if (legacyReach.ok && legacyReach.value !== null) reach = legacyReach.value;
  }
  if (views === null) {
    const legacyViews = await fetchSinglePageInsight(pageId, 'page_video_views', pageToken);
    if (legacyViews.ok && legacyViews.value !== null) views = legacyViews.value;
  }

  // Query engagements independently so it never breaks views/reach
  const engRes = await fetchSinglePageInsight(pageId, 'page_post_engagements', pageToken);
  if (engRes.ok && engRes.value !== null) {
    engagedUsers = engRes.value;
  }

  const reelsRes = await fetchGraphJson<{
    summary?: { total_count?: number };
    data?: unknown[];
  }>(`/${encodeURIComponent(pageId)}/video_reels?fields=id&limit=100&summary=true`, pageToken);

  if (reelsRes.ok) {
    if (typeof reelsRes.data.summary?.total_count === 'number') {
      reelsCount = Math.max(0, Math.round(reelsRes.data.summary.total_count));
    } else if (Array.isArray(reelsRes.data.data)) {
      reelsCount = reelsRes.data.data.length;
    }
  }

  const reach30d = reach ?? 0;
  const views30d = views ?? 0;
  const engBase = reach30d > 0 ? reach30d : views30d;
  const engagementRate =
    engBase > 0 && engagedUsers !== null && engagedUsers > 0
      ? Math.min(100, Number(((engagedUsers / engBase) * 100).toFixed(2)))
      : 0;

  if (reach === null && views === null && engagedUsers === null) {
    insightsWarning = true;
  }

  return { reach30d, views30d, reelsCount, engagementRate, insightsWarning };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++;
        results[current] = await fn(items[current], current);
      }
    })
  );
  return results;
}

export function createMetaApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // In-memory account token cache bound strictly to `${uid}:${fbUserId}`.
  // Never written to disk, Firestore, logs, or returned to clients.
  interface CachedAccountToken {
    uid: string;
    fbUserId: string;
    accessToken: string;
    tokenHint: string;
    expiresAt: number;
  }

  const accountTokenVault = new Map<string, CachedAccountToken>();

  function sweepExpiredAccountTokens(): void {
    const now = Date.now();
    for (const [key, entry] of accountTokenVault.entries()) {
      if (entry.expiresAt <= now) {
        accountTokenVault.delete(key);
      }
    }
  }

  function isValidMetaId(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^\d{5,32}$/.test(trimmed) ? trimmed : null;
  }

  function cacheAccountToken(uid: string, fbUserId: string, accessToken: string): void {
    sweepExpiredAccountTokens();
    const key = `${uid}:${fbUserId}`;
    if (!accountTokenVault.has(key) && accountTokenVault.size >= MAX_CACHED_ACCOUNTS) {
      const oldestKey = accountTokenVault.keys().next().value;
      if (oldestKey) accountTokenVault.delete(oldestKey);
    }
    accountTokenVault.set(key, {
      uid,
      fbUserId,
      accessToken,
      tokenHint: maskTokenHint(accessToken),
      expiresAt: Date.now() + ACCOUNT_TOKEN_TTL_MS,
    });
  }

  // Return only the fbUserIds (never raw tokens) ready under the signed-in user
  app.get(
    '/api/meta/accounts/ready',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      sweepExpiredAccountTokens();
      const ready: { fbUserId: string; tokenHint: string }[] = [];
      for (const entry of accountTokenVault.values()) {
        if (entry.uid === req.uid) {
          ready.push({ fbUserId: entry.fbUserId, tokenHint: entry.tokenHint });
        }
      }
      res.json({
        accounts: ready,
        persistentEncryption: HAS_PERSISTENT_ENCRYPTION_KEY,
      });
    }
  );

  // Hydrate server RAM vault from AES-256-GCM sealed blobs stored in user's Firestore fbTokens
  app.post(
    '/api/meta/accounts/hydrate',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      sweepExpiredAccountTokens();
      const items = Array.isArray(req.body?.accounts) ? req.body.accounts.slice(0, 100) : [];
      const uid = req.uid as string;
      const ready: { fbUserId: string; tokenHint: string }[] = [];
      const missing: string[] = [];

      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const fbUserId = isValidMetaId((rawItem as { fbUserId?: unknown }).fbUserId);
        if (!fbUserId) continue;

        const existing = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (existing && existing.uid === uid) {
          ready.push({ fbUserId, tokenHint: existing.tokenHint });
          continue;
        }

        const unsealed = unsealMetaToken(
          uid,
          fbUserId,
          (rawItem as { sealedToken?: unknown }).sealedToken
        );
        if (unsealed) {
          cacheAccountToken(uid, fbUserId, unsealed);
          ready.push({ fbUserId, tokenHint: maskTokenHint(unsealed) });
        } else {
          missing.push(fbUserId);
        }
      }

      res.json({
        ready,
        missing,
        persistentEncryption: HAS_PERSISTENT_ENCRYPTION_KEY,
      });
    }
  );

  // Immediately clear a cached account token on disconnect or unlink
  app.post(
    '/api/meta/accounts/forget',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const fbUserId = isValidMetaId(req.body?.fbUserId);
      if (fbUserId && req.uid) {
        accountTokenVault.delete(`${req.uid}:${fbUserId}`);
      }
      res.json({ ok: true });
    }
  );

  // Verify a pasted Meta access token without storing or logging it
  app.post(
    '/api/meta/check',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const accessToken = validateAccessTokenInput(req.body?.accessToken);
      if (!accessToken) {
        res.status(400).json({ error: 'Please paste a valid Facebook access token.' });
        return;
      }

      const meRes = await fetchGraphJson<{ id?: string; name?: string }>(
        '/me?fields=id,name',
        accessToken
      );

      if (!meRes.ok || !meRes.data.id) {
        res.status(meRes.ok ? 400 : meRes.status >= 500 ? 500 : 400).json({
          valid: false,
          error: meRes.ok ? 'Unable to identify Facebook profile.' : meRes.message,
        });
        return;
      }

      res.json({
        valid: true,
        fbUserId: String(meRes.data.id),
        name: String(meRes.data.name ?? 'Facebook Account'),
        tokenHint: maskTokenHint(accessToken),
      });
    }
  );

  // Shared Graph API profile + Pages + insights sync helper
  async function runMetaAccountSync(uid: string, accessToken: string) {
    const meRes = await fetchGraphJson<{ id?: string; name?: string }>(
      '/me?fields=id,name',
      accessToken
    );

    if (!meRes.ok || !meRes.data.id) {
      return {
        ok: false as const,
        status: !meRes.ok && isMetaTokenIssueCode(meRes.code) ? 401 : 400,
        tokenIssue: !meRes.ok ? isMetaTokenIssueCode(meRes.code) : true,
        error: meRes.ok ? 'Unable to verify Facebook profile.' : meRes.message,
      };
    }

    const fbUserId = String(meRes.data.id);
    const fbUserName = String(meRes.data.name ?? 'Facebook Account');

    const collectedPages: GraphAccountItem[] = [];
    let afterCursor: string | null = null;
    let pagesPermissionWarning = false;

    for (let pageLoop = 0; pageLoop < 4; pageLoop++) {
      const cursorQuery: string = afterCursor
        ? `&after=${encodeURIComponent(afterCursor)}`
        : '';
      type AccountsPageResponse = {
        data?: GraphAccountItem[];
        paging?: { cursors?: { after?: string }; next?: string };
      };
      const pagesRes:
        | { ok: true; data: AccountsPageResponse }
        | { ok: false; status: number; message: string; code?: number } =
        await fetchGraphJson<AccountsPageResponse>(
          `/me/accounts?fields=id,name,category,username,fan_count,followers_count,is_published,access_token,picture.type(normal){url}&limit=100${cursorQuery}`,
          accessToken
        );

      if (!pagesRes.ok) {
        if (pageLoop === 0) {
          pagesPermissionWarning = true;
          break;
        }
        break;
      }

      const batch = Array.isArray(pagesRes.data.data) ? pagesRes.data.data : [];
      for (const item of batch) {
        if (item && item.id && item.name) {
          collectedPages.push(item);
        }
      }

      if (
        collectedPages.length >= MAX_PAGES_TO_FETCH ||
        !pagesRes.data.paging?.next ||
        !pagesRes.data.paging?.cursors?.after
      ) {
        break;
      }
      afterCursor = pagesRes.data.paging.cursors.after;
    }

    const warnings: string[] = [];
    if (pagesPermissionWarning) {
      warnings.push(
        'Could not list Pages. Make sure your token includes the pages_show_list permission.'
      );
    }

    let missingInsightsCount = 0;
    let skippedInsightsCount = 0;
    const targetPages = collectedPages.slice(0, MAX_PAGES_TO_FETCH);
    const normalizedPages = await mapWithConcurrency(
      targetPages,
      INSIGHTS_CONCURRENCY,
      async (item, index) => {
        const followers = Math.max(
          0,
          Math.round(
            typeof item.followers_count === 'number'
              ? item.followers_count
              : typeof item.fan_count === 'number'
              ? item.fan_count
              : 0
          )
        );

        let metrics = {
          reach30d: 0,
          views30d: 0,
          reelsCount: 0,
          engagementRate: 0,
          insightsWarning: false,
        };

        if (item.access_token) {
          if (index < MAX_INSIGHTS_PAGES) {
            metrics = await fetchPageOptionalMetrics(item.id, item.access_token);
            if (metrics.insightsWarning) missingInsightsCount += 1;
          } else {
            skippedInsightsCount += 1;
          }
        }

        const rawPic = item.picture?.data?.url;
        const pictureUrl =
          typeof rawPic === 'string' &&
          rawPic.startsWith('https://') &&
          rawPic.length <= 1000
            ? rawPic
            : undefined;

        return {
          fbPageId: String(item.id),
          name: String(item.name).slice(0, 120),
          handle: item.username ? `@${String(item.username).replace(/^@/, '')}` : '',
          ...(pictureUrl ? { pictureUrl } : {}),
          category: String(item.category ?? 'General').slice(0, 60),
          status: item.is_published === false ? ('paused' as const) : ('active' as const),
          followers,
          reach30d: metrics.reach30d,
          views30d: metrics.views30d,
          engagementRate: metrics.engagementRate,
          reelsCount: metrics.reelsCount,
        };
      }
    );

    if (missingInsightsCount > 0) {
      warnings.push(
        `Insights could not be loaded for ${missingInsightsCount} page(s). Ensure your token includes read_insights and pages_read_engagement permissions.`
      );
    }

    if (skippedInsightsCount > 0) {
      warnings.push(
        `Insights were fetched for the first ${MAX_INSIGHTS_PAGES} pages; ${skippedInsightsCount} additional page(s) were synced with follower counts only.`
      );
    }

    if (!pagesPermissionWarning && normalizedPages.length === 0) {
      warnings.push(
        'Token is valid, but Facebook returned 0 Pages for this account. Verify pages_show_list permission and Page selection.'
      );
    }

    let sealedToken: string | undefined;
    if (/^\d{5,32}$/.test(fbUserId)) {
      cacheAccountToken(uid, fbUserId, accessToken);
      sealedToken = sealMetaToken(uid, fbUserId, accessToken);
    }

    return {
      ok: true as const,
      payload: {
        account: {
          fbUserId,
          name: fbUserName,
          tokenHint: maskTokenHint(accessToken),
          status: 'connected' as const,
        },
        pages: normalizedPages,
        warnings,
        sealedToken: sealedToken ?? null,
        persistentEncryption: HAS_PERSISTENT_ENCRYPTION_KEY,
      },
    };
  }

  // Validate a freshly pasted token, cache in RAM, seal with AES-256-GCM, and sync Pages
  app.post(
    '/api/meta/sync',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const accessToken = validateAccessTokenInput(req.body?.accessToken);
      if (!accessToken) {
        res.status(400).json({
          tokenIssue: true,
          error: 'Please paste a valid Facebook access token.',
        });
        return;
      }

      const result = await runMetaAccountSync(req.uid as string, accessToken);
      if (!result.ok) {
        res.status(result.status).json({
          tokenIssue: result.tokenIssue,
          error: result.error,
        });
        return;
      }
      res.json(result.payload);
    }
  );

  // One-click sync using stored sealed token (or RAM cache) — never prompts unless token fails
  app.post(
    '/api/meta/accounts/sync-saved',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const fbUserId = isValidMetaId(req.body?.fbUserId);
      if (!fbUserId) {
        res.status(400).json({
          tokenIssue: true,
          error: 'Missing Facebook account ID. Please connect with a token.',
        });
        return;
      }

      const uid = req.uid as string;
      sweepExpiredAccountTokens();
      let accessToken = accountTokenVault.get(`${uid}:${fbUserId}`)?.accessToken ?? null;
      if (!accessToken) {
        accessToken = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
      }

      if (!accessToken) {
        res.status(401).json({
          tokenIssue: true,
          error:
            'Stored token is unavailable or could not be decrypted. Please enter your token once to reconnect.',
        });
        return;
      }

      const result = await runMetaAccountSync(uid, accessToken);
      if (!result.ok) {
        if (result.tokenIssue) {
          accountTokenVault.delete(`${uid}:${fbUserId}`);
        }
        res.status(result.status).json({
          tokenIssue: result.tokenIssue,
          error: result.error,
        });
        return;
      }

      res.json(result.payload);
    }
  );

  // Short-lived Reel upload sessions (RAM cache + AES-256-GCM stateless sealedSession for serverless compatibility)
  const reelSessions = new Map<string, ReelUploadSession>();

  function sweepExpiredReelSessions(): void {
    const now = Date.now();
    for (const [sid, session] of reelSessions.entries()) {
      if (session.expiresAt <= now) {
        reelSessions.delete(sid);
      }
    }
  }

  function isValidMetaPageId(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^\d{5,32}$/.test(trimmed) ? trimmed : null;
  }

  function isValidSessionId(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^[a-f0-9]{48}$/.test(trimmed) ? trimmed : null;
  }

  function isAllowedRuploadUrl(rawUrl: unknown): string | null {
    if (typeof rawUrl !== 'string') return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:') return null;
      if (parsed.hostname !== 'rupload.facebook.com') return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  function sealReelSession(uid: string, session: ReelUploadSession): string {
    return sealWithAad(
      `reel-session:${uid}`,
      JSON.stringify({
        pageId: session.pageId,
        pageName: session.pageName,
        pageAccessToken: session.pageAccessToken,
        videoId: session.videoId,
        uploadUrl: session.uploadUrl,
        uploaded: session.uploaded,
        expiresAt: session.expiresAt,
      })
    );
  }

  function unsealReelSession(uid: string, sealed: unknown): ReelUploadSession | null {
    const raw = unsealWithAad(`reel-session:${uid}`, sealed, 8192);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ReelUploadSession>;
      const pageId = isValidMetaPageId(parsed.pageId);
      const safeUploadUrl = isAllowedRuploadUrl(parsed.uploadUrl);
      const pageAccessToken = validateAccessTokenInput(parsed.pageAccessToken);
      const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0;
      if (
        !pageId ||
        !safeUploadUrl ||
        !pageAccessToken ||
        typeof parsed.videoId !== 'string' ||
        !parsed.videoId ||
        expiresAt <= Date.now()
      ) {
        return null;
      }
      return {
        uid,
        pageId,
        pageName: typeof parsed.pageName === 'string' ? parsed.pageName.slice(0, 120) : 'Facebook Page',
        pageAccessToken,
        videoId: parsed.videoId.slice(0, 120),
        uploadUrl: safeUploadUrl,
        uploaded: Boolean(parsed.uploaded),
        expiresAt,
      };
    } catch {
      return null;
    }
  }

  function resolveReelSession(
    uid: string,
    sessionId: string | null,
    sealedSession: unknown
  ): ReelUploadSession | null {
    sweepExpiredReelSessions();
    if (sessionId) {
      const existing = reelSessions.get(sessionId);
      if (existing && existing.uid === uid && existing.expiresAt > Date.now()) {
        return existing;
      }
    }
    return unsealReelSession(uid, sealedSession);
  }

  function extractSafePermalink(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('/')) {
      return `https://www.facebook.com${trimmed}`.slice(0, 500);
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') return undefined;
      if (
        parsed.hostname !== 'www.facebook.com' &&
        parsed.hostname !== 'facebook.com' &&
        parsed.hostname !== 'fb.watch'
      ) {
        return undefined;
      }
      return parsed.toString().slice(0, 500);
    } catch {
      return undefined;
    }
  }

  async function postGraphForm<T>(
    endpointPath: string,
    bearerToken: string,
    fields: Record<string, string>
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; code?: number }> {
    const url = `${GRAPH_BASE}${endpointPath}`;
    try {
      const bodyParams = new URLSearchParams(fields);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: bodyParams.toString(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }

      if (!res.ok) {
        const errPayload = body as GraphErrorPayload | null;
        return {
          ok: false,
          status: res.status,
          code: errPayload?.error?.code,
          message: formatMetaErrorMessage(errPayload, res.status),
        };
      }

      return { ok: true, data: body as T };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      return {
        ok: false,
        status: 504,
        message: isTimeout
          ? 'Timed out while contacting Facebook Graph API.'
          : 'Network error while contacting Facebook Graph API.',
      };
    }
  }

  // Step 1: Resolve Page Access Token & initialize Facebook Reel upload session
  app.post(
    '/api/meta/reels/start',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      sweepExpiredReelSessions();
      if (reelSessions.size >= MAX_REEL_SESSIONS) {
        res.status(429).json({
          error: 'Too many active upload sessions. Please try again in a minute.',
        });
        return;
      }

      const pageId = isValidMetaPageId(req.body?.pageId);
      if (!pageId) {
        res.status(400).json({
          error: 'Selected page is missing a valid numeric Facebook Page ID. Sync your account first.',
        });
        return;
      }

      const providedToken = validateAccessTokenInput(req.body?.accessToken);
      const fbUserId = isValidMetaId(req.body?.fbUserId);
      const uid = req.uid as string;
      let accessToken = providedToken;
      let updatedSealedToken: string | null = null;
      let updatedTokenHint: string | null = null;

      if (!accessToken && fbUserId) {
        sweepExpiredAccountTokens();
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          accessToken = cached.accessToken;
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            accessToken = unsealed;
          }
        }
      }

      if (!accessToken) {
        res.status(401).json({
          tokenIssue: true,
          error:
            'No active stored token found for this account. Please paste your token once below to reconnect.',
        });
        return;
      }

      if (providedToken && fbUserId) {
        const meCheck = await fetchGraphJson<{ id?: string }>('/me?fields=id', providedToken);
        if (meCheck.ok && String(meCheck.data.id ?? '') === fbUserId) {
          cacheAccountToken(uid, fbUserId, providedToken);
          updatedSealedToken = sealMetaToken(uid, fbUserId, providedToken);
          updatedTokenHint = maskTokenHint(providedToken);
        }
      }

      let pageAccessToken: string | null = null;
      let pageName = 'Facebook Page';

      const directPageRes = await fetchGraphJson<{
        id?: string;
        name?: string;
        access_token?: string;
      }>(`/${pageId}?fields=id,name,access_token`, accessToken);

      if (directPageRes.ok && directPageRes.data.access_token) {
        pageAccessToken = directPageRes.data.access_token;
        pageName = String(directPageRes.data.name ?? pageName).slice(0, 120);
      } else {
        const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
          '/me?fields=id,name',
          accessToken
        );
        if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
          pageAccessToken = accessToken;
          pageName = String(mePageRes.data.name ?? pageName).slice(0, 120);
        } else {
          const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
          if (isTokenErr && fbUserId && !providedToken) {
            accountTokenVault.delete(`${uid}:${fbUserId}`);
          }
          res.status(isTokenErr ? 401 : 400).json({
            tokenIssue: isTokenErr || directPageRes.ok,
            error: directPageRes.ok
              ? 'Could not retrieve a Page access token for this Page. Make sure your token includes pages_show_list, pages_read_engagement, and pages_manage_posts.'
              : directPageRes.message,
          });
          return;
        }
      }

      const startRes = await postGraphForm<{
        video_id?: string;
        upload_url?: string;
      }>(`/${pageId}/video_reels`, pageAccessToken, {
        upload_phase: 'start',
      });

      if (!startRes.ok || !startRes.data.video_id || !startRes.data.upload_url) {
        const isTokenErr = !startRes.ok && isMetaTokenIssueCode(startRes.code);
        if (isTokenErr && fbUserId && !providedToken) {
          accountTokenVault.delete(`${uid}:${fbUserId}`);
        }
        res.status(isTokenErr ? 401 : startRes.ok ? 400 : startRes.status >= 500 ? 500 : 400).json({
          tokenIssue: isTokenErr || startRes.ok,
          error: startRes.ok
            ? 'Facebook did not return a Reel upload session. Check pages_manage_posts permission.'
            : startRes.message,
        });
        return;
      }

      const safeUploadUrl = isAllowedRuploadUrl(startRes.data.upload_url);
      if (!safeUploadUrl) {
        res.status(502).json({
          error: 'Received an unexpected upload destination from Facebook.',
        });
        return;
      }

      const sessionId = crypto.randomBytes(24).toString('hex');
      const session: ReelUploadSession = {
        uid,
        pageId,
        pageName,
        pageAccessToken,
        videoId: String(startRes.data.video_id).slice(0, 120),
        uploadUrl: safeUploadUrl,
        uploaded: false,
        expiresAt: Date.now() + REEL_SESSION_TTL_MS,
      };
      reelSessions.set(sessionId, session);

      res.json({
        sessionId,
        sealedSession: sealReelSession(uid, session),
        videoId: session.videoId,
        pageName,
        sealedToken: updatedSealedToken,
        tokenHint: updatedTokenHint,
      });
    }
  );

  // Step 2: Upload raw MP4/MOV video chunk to Meta rupload.facebook.com (supports files up to 500 MB via <= 3.5 MB chunks)
  app.post(
    '/api/meta/reels/upload',
    requireFirebaseAuth,
    express.raw({
      type: ['video/*', 'application/octet-stream'],
      limit: MAX_CHUNK_BYTES,
    }),
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.uid as string;
      const sessionId = isValidSessionId(req.query.sessionId);
      const sealedHeader = req.headers['x-reel-session'];
      const session = resolveReelSession(
        uid,
        sessionId,
        Array.isArray(sealedHeader) ? sealedHeader[0] : sealedHeader
      );

      if (!session) {
        res.status(404).json({ error: 'Upload session not found or expired. Please start again.' });
        return;
      }

      const rawBuffer = Buffer.isBuffer(req.body)
        ? req.body
        : req.body instanceof Uint8Array
        ? Buffer.from(req.body)
        : null;

      if (!rawBuffer || rawBuffer.length === 0) {
        res.status(400).json({ error: 'No video file data received.' });
        return;
      }

      if (rawBuffer.length > MAX_CHUNK_BYTES) {
        res.status(413).json({ error: 'Upload chunk exceeds the 4 MB serverless chunk limit.' });
        return;
      }

      const rawOffsetHeader = Array.isArray(req.headers['x-upload-offset'])
        ? req.headers['x-upload-offset'][0]
        : req.headers['x-upload-offset'];
      const rawTotalHeader = Array.isArray(req.headers['x-file-size'])
        ? req.headers['x-file-size'][0]
        : req.headers['x-file-size'];

      const offset =
        typeof rawOffsetHeader === 'string' && /^\d+$/.test(rawOffsetHeader.trim())
          ? Number(rawOffsetHeader.trim())
          : 0;
      const totalFileSize =
        typeof rawTotalHeader === 'string' && /^\d+$/.test(rawTotalHeader.trim())
          ? Number(rawTotalHeader.trim())
          : rawBuffer.length;

      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(totalFileSize) ||
        offset < 0 ||
        totalFileSize <= 0 ||
        totalFileSize > MAX_REEL_BYTES ||
        offset + rawBuffer.length > totalFileSize
      ) {
        res.status(400).json({ error: 'Invalid upload byte range.' });
        return;
      }

      try {
        const uploadRes = await fetch(session.uploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `OAuth ${session.pageAccessToken}`,
            offset: String(offset),
            file_size: String(totalFileSize),
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(rawBuffer.length),
          },
          body: new Uint8Array(rawBuffer),
          signal: AbortSignal.timeout(REEL_UPLOAD_TIMEOUT_MS),
        });

        let payload: unknown = null;
        try {
          payload = await uploadRes.json();
        } catch {
          payload = null;
        }

        if (!uploadRes.ok) {
          const errPayload = payload as (GraphErrorPayload & {
            debug_info?: { message?: string };
          }) | null;
          const debugMessage =
            typeof errPayload?.debug_info?.message === 'string'
              ? errPayload.debug_info.message.slice(0, 220)
              : null;
          const statusOut = uploadRes.status >= 500 ? 502 : 400;
          res.status(statusOut).json({
            error: debugMessage || formatMetaErrorMessage(errPayload, uploadRes.status),
          });
          return;
        }

        const nextOffset = offset + rawBuffer.length;
        const isComplete = nextOffset >= totalFileSize;
        session.uploaded = isComplete;
        session.expiresAt = Date.now() + REEL_SESSION_TTL_MS;
        if (sessionId) {
          reelSessions.set(sessionId, session);
        }

        res.json({
          ok: true,
          videoId: session.videoId,
          nextOffset,
          complete: isComplete,
          sealedSession: sealReelSession(uid, session),
        });
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === 'TimeoutError';
        res.status(504).json({
          error: isTimeout
            ? 'Video chunk upload to Facebook timed out. Please retry.'
            : 'Network error while uploading video chunk to Facebook.',
        });
      }
    }
  );

  // Step 3: Finish upload & publish (or save as draft) Reel on the Page
  app.post(
    '/api/meta/reels/publish',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.uid as string;
      const sessionId = isValidSessionId(req.body?.sessionId);
      const session = resolveReelSession(uid, sessionId, req.body?.sealedSession);

      if (!session) {
        res.status(404).json({ error: 'Upload session not found or expired. Please start again.' });
        return;
      }

      if (!session.uploaded) {
        res.status(400).json({ error: 'Video bytes have not been uploaded yet.' });
        return;
      }

      const rawCaption = typeof req.body?.description === 'string' ? req.body.description : '';
      const description = rawCaption.trim().slice(0, 2200);
      const videoState =
        req.body?.videoState === 'DRAFT'
          ? 'DRAFT'
          : req.body?.videoState === 'SCHEDULED'
          ? 'SCHEDULED'
          : 'PUBLISHED';

      let scheduledPublishTime: number | undefined;
      let scheduledAdjustedFrom: number | undefined;
      if (videoState === 'SCHEDULED') {
        const rawScheduled = Number(req.body?.scheduledPublishTime);
        if (!Number.isInteger(rawScheduled) || rawScheduled <= 0) {
          res.status(400).json({ error: 'Invalid scheduled publish time for Reel.' });
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const minSec = nowSec + 10 * 60;
        const maxSec = nowSec + 29 * 24 * 60 * 60;
        scheduledPublishTime = rawScheduled;
        if (scheduledPublishTime < minSec) {
          scheduledAdjustedFrom = scheduledPublishTime;
          scheduledPublishTime = nowSec + 60 * 60; // Move past / <10m posts to +1 hr
        }
        if (scheduledPublishTime > maxSec) {
          res.status(400).json({
            error: 'Reel scheduled time exceeds Facebook’s 29-day API scheduling limit.',
          });
          return;
        }
      }

      const finishRes = await postGraphForm<{
        success?: boolean;
        post_id?: string;
        message?: string;
      }>(`/${session.pageId}/video_reels`, session.pageAccessToken, {
        upload_phase: 'finish',
        video_id: session.videoId,
        video_state: videoState,
        ...(scheduledPublishTime !== undefined
          ? { scheduled_publish_time: String(scheduledPublishTime) }
          : {}),
        ...(description ? { description } : {}),
      });

      if (!finishRes.ok) {
        res.status(finishRes.status >= 500 ? 500 : 400).json({
          error: finishRes.message,
        });
        return;
      }

      let permalinkUrl: string | undefined;
      try {
        const infoRes = await fetchGraphJson<{ permalink_url?: string }>(
          `/${encodeURIComponent(session.videoId)}?fields=permalink_url`,
          session.pageAccessToken
        );
        if (infoRes.ok) {
          permalinkUrl = extractSafePermalink(infoRes.data.permalink_url);
        }
      } catch {
        permalinkUrl = undefined;
      }

      const result = {
        ok: true,
        videoId: session.videoId,
        pageId: session.pageId,
        pageName: session.pageName,
        videoState,
        scheduledPublishTime: scheduledPublishTime ?? null,
        scheduledAdjustedFrom: scheduledAdjustedFrom ?? null,
        permalinkUrl: permalinkUrl ?? null,
        success: Boolean(finishRes.data.success ?? true),
      };

      if (sessionId) {
        reelSessions.delete(sessionId);
      }
      res.json(result);
    }
  );

  // Cancel & purge an in-progress Reel upload session
  app.post(
    '/api/meta/reels/cancel',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const sessionId = isValidSessionId(req.body?.sessionId);
      if (sessionId) {
        const session = reelSessions.get(sessionId);
        if (session && session.uid === req.uid) {
          reelSessions.delete(sessionId);
        }
      }
      res.json({ ok: true });
    }
  );

  // Cloudflare R2 status (exposes only boolean + names of missing env vars, never secret values)
  app.get(
    '/api/r2/status',
    requireFirebaseAuth,
    (_req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      res.json({
        configured: Boolean(config),
        missing,
        maxFileBytes: MAX_R2_VIDEO_BYTES,
        publicDomain: Boolean(config?.publicBaseUrl),
      });
    }
  );

  // Mint a short-lived presigned PUT URL so the browser uploads large video files straight to Cloudflare R2
  app.post(
    '/api/r2/presign',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      if (!config) {
        res.status(503).json({
          r2NotConfigured: true,
          missing,
          error: `Cloudflare R2 is not configured yet. Missing: ${missing.join(', ')}.`,
        });
        return;
      }

      const isImage = req.body?.kind === 'image';
      const fileName =
        typeof req.body?.fileName === 'string'
          ? req.body.fileName.trim()
          : isImage
          ? 'image.jpg'
          : 'reel.mp4';
      const rawType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim().toLowerCase() : '';
      const fileSize = Number(req.body?.fileSize);

      if (!Number.isFinite(fileSize) || fileSize <= 0) {
        res.status(400).json({ error: isImage ? 'Invalid image file size.' : 'Invalid video file size.' });
        return;
      }

      let contentType: string;
      let objectKey: string;
      const uid = req.uid as string;

      if (isImage) {
        const safeImgType = getSafeImageMimeType(rawType);
        if (!safeImgType) {
          res.status(400).json({ error: 'Only JPG, PNG, and WebP images are supported.' });
          return;
        }
        if (fileSize > MAX_R2_IMAGE_BYTES) {
          res.status(413).json({ error: 'Image exceeds the 10 MB upload limit.' });
          return;
        }
        contentType = safeImgType;
        const ext = getSafeImageExtension(fileName, contentType);
        objectKey = `images/${uid}/${Date.now()}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
      } else {
        contentType = rawType.startsWith('video/') ? rawType : 'video/mp4';
        if (fileSize > MAX_R2_VIDEO_BYTES) {
          res.status(413).json({ error: 'Video exceeds the 1 GB Cloudflare R2 upload limit.' });
          return;
        }
        const ext = getSafeVideoExtension(fileName, contentType);
        objectKey = `reels/${uid}/${Date.now()}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
      }

      try {
        const s3 = getR2Client(config);
        const putCmd = new PutObjectCommand({
          Bucket: config.bucketName,
          Key: objectKey,
          ContentType: contentType,
        });
        const uploadUrl = await getSignedUrl(s3, putCmd, {
          expiresIn: R2_PRESIGN_PUT_EXPIRES_SEC,
        });

        res.json({
          objectKey,
          uploadUrl,
          contentType,
          expiresIn: R2_PRESIGN_PUT_EXPIRES_SEC,
        });
      } catch {
        res.status(500).json({
          error: 'Could not create Cloudflare R2 upload URL. Verify R2 credentials and bucket name.',
        });
      }
    }
  );

  // Delete a user-owned object from Cloudflare R2
  app.post(
    '/api/r2/delete',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.json({ ok: true });
        return;
      }
      const objectKey = isSafeR2ObjectKey(req.uid as string, req.body?.objectKey);
      if (!objectKey) {
        res.status(400).json({ error: 'Invalid object key.' });
        return;
      }
      try {
        const s3 = getR2Client(config);
        await s3.send(
          new DeleteObjectCommand({
            Bucket: config.bucketName,
            Key: objectKey,
          })
        );
      } catch {
        // Best-effort cleanup
      }
      res.json({ ok: true });
    }
  );

  // Production Reel publish flow via Cloudflare R2 + official Meta file_url ingestion (0 video bytes pass through Vercel/Node)
  app.post(
    '/api/meta/reels/publish-url',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      if (!config) {
        res.status(503).json({
          r2NotConfigured: true,
          missing,
          error: `Cloudflare R2 is not configured yet. Missing: ${missing.join(', ')}.`,
        });
        return;
      }

      const uid = req.uid as string;
      const pageId = isValidMetaPageId(req.body?.pageId);
      if (!pageId) {
        res.status(400).json({
          error: 'Selected page is missing a valid numeric Facebook Page ID. Sync your account first.',
        });
        return;
      }

      const objectKey = isSafeR2ObjectKey(uid, req.body?.objectKey);
      if (!objectKey) {
        res.status(400).json({ error: 'Invalid uploaded video reference.' });
        return;
      }

      const providedToken = validateAccessTokenInput(req.body?.accessToken);
      const fbUserId = isValidMetaId(req.body?.fbUserId);
      let accessToken = providedToken;
      let updatedSealedToken: string | null = null;
      let updatedTokenHint: string | null = null;

      if (!accessToken && fbUserId) {
        sweepExpiredAccountTokens();
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          accessToken = cached.accessToken;
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            accessToken = unsealed;
          }
        }
      }

      if (!accessToken) {
        res.status(401).json({
          tokenIssue: true,
          error:
            'No active stored token found for this account. Please paste your token once below to reconnect.',
        });
        return;
      }

      if (providedToken && fbUserId) {
        const meCheck = await fetchGraphJson<{ id?: string }>('/me?fields=id', providedToken);
        if (meCheck.ok && String(meCheck.data.id ?? '') === fbUserId) {
          cacheAccountToken(uid, fbUserId, providedToken);
          updatedSealedToken = sealMetaToken(uid, fbUserId, providedToken);
          updatedTokenHint = maskTokenHint(providedToken);
        }
      }

      // Resolve Page Access Token
      let pageAccessToken: string | null = null;
      let pageName = 'Facebook Page';

      const directPageRes = await fetchGraphJson<{
        id?: string;
        name?: string;
        access_token?: string;
      }>(`/${pageId}?fields=id,name,access_token`, accessToken);

      if (directPageRes.ok && directPageRes.data.access_token) {
        pageAccessToken = directPageRes.data.access_token;
        pageName = String(directPageRes.data.name ?? pageName).slice(0, 120);
      } else {
        const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
          '/me?fields=id,name',
          accessToken
        );
        if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
          pageAccessToken = accessToken;
          pageName = String(mePageRes.data.name ?? pageName).slice(0, 120);
        } else {
          const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
          if (isTokenErr && fbUserId && !providedToken) {
            accountTokenVault.delete(`${uid}:${fbUserId}`);
          }
          res.status(isTokenErr ? 401 : 400).json({
            tokenIssue: isTokenErr || directPageRes.ok,
            error: directPageRes.ok
              ? 'Could not retrieve a Page access token for this Page. Make sure your token includes pages_show_list, pages_read_engagement, and pages_manage_posts.'
              : directPageRes.message,
          });
          return;
        }
      }

      // Build public CDN URL (if R2_PUBLIC_BASE_URL is set) OR 1-hour presigned GET URL so bucket stays private
      let fileUrl: string;
      if (config.publicBaseUrl) {
        fileUrl = `${config.publicBaseUrl}/${encodeObjectKeyPath(objectKey)}`;
      } else {
        try {
          const s3 = getR2Client(config);
          fileUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({
              Bucket: config.bucketName,
              Key: objectKey,
            }),
            { expiresIn: R2_PRESIGN_GET_EXPIRES_SEC }
          );
        } catch {
          res.status(500).json({
            error: 'Could not generate a Cloudflare R2 download URL for Facebook.',
          });
          return;
        }
      }

      // Step 1: Initialize Meta Reel upload session
      const startRes = await postGraphForm<{
        video_id?: string;
        upload_url?: string;
      }>(`/${pageId}/video_reels`, pageAccessToken, {
        upload_phase: 'start',
      });

      if (!startRes.ok || !startRes.data.video_id || !startRes.data.upload_url) {
        const isTokenErr = !startRes.ok && isMetaTokenIssueCode(startRes.code);
        if (isTokenErr && fbUserId && !providedToken) {
          accountTokenVault.delete(`${uid}:${fbUserId}`);
        }
        res.status(isTokenErr ? 401 : startRes.ok ? 400 : startRes.status >= 500 ? 500 : 400).json({
          tokenIssue: isTokenErr || startRes.ok,
          error: startRes.ok
            ? 'Facebook did not return a Reel upload session. Check pages_manage_posts permission.'
            : startRes.message,
        });
        return;
      }

      const safeUploadUrl = isAllowedRuploadUrl(startRes.data.upload_url);
      if (!safeUploadUrl) {
        res.status(502).json({
          error: 'Received an unexpected upload destination from Facebook.',
        });
        return;
      }

      const videoId = String(startRes.data.video_id).slice(0, 120);

      // Step 2: Tell Meta to pull the video straight from Cloudflare R2 via official file_url header
      try {
        const ingestRes = await fetch(safeUploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `OAuth ${pageAccessToken}`,
            file_url: fileUrl,
          },
          signal: AbortSignal.timeout(REEL_UPLOAD_TIMEOUT_MS),
        });

        let ingestPayload: unknown = null;
        try {
          ingestPayload = await ingestRes.json();
        } catch {
          ingestPayload = null;
        }

        if (!ingestRes.ok) {
          const errPayload = ingestPayload as (GraphErrorPayload & {
            debug_info?: { message?: string };
          }) | null;
          const debugMsg =
            typeof errPayload?.debug_info?.message === 'string'
              ? errPayload.debug_info.message.slice(0, 220)
              : null;
          res.status(ingestRes.status >= 500 ? 502 : 400).json({
            step: 'ingest',
            videoId,
            error: debugMsg || formatMetaErrorMessage(errPayload, ingestRes.status),
          });
          return;
        }
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === 'TimeoutError';
        res.status(504).json({
          step: 'ingest',
          videoId,
          error: isTimeout
            ? 'Timed out while Facebook pulled the video from Cloudflare R2.'
            : 'Network error while sending the video URL to Facebook.',
        });
        return;
      }

      // Step 3: Finish & publish (or save as draft / schedule)
      const rawCaption = typeof req.body?.description === 'string' ? req.body.description : '';
      const description = rawCaption.trim().slice(0, 2200);
      const videoState =
        req.body?.videoState === 'DRAFT'
          ? 'DRAFT'
          : req.body?.videoState === 'SCHEDULED'
          ? 'SCHEDULED'
          : 'PUBLISHED';

      let scheduledPublishTime: number | undefined;
      let scheduledAdjustedFrom: number | undefined;
      if (videoState === 'SCHEDULED') {
        const rawScheduled = Number(req.body?.scheduledPublishTime);
        if (!Number.isInteger(rawScheduled) || rawScheduled <= 0) {
          res.status(400).json({
            step: 'finish',
            videoId,
            error: 'Invalid scheduled publish time for Reel.',
          });
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const minSec = nowSec + 10 * 60;
        const maxSec = nowSec + 29 * 24 * 60 * 60;
        scheduledPublishTime = rawScheduled;
        if (scheduledPublishTime < minSec) {
          scheduledAdjustedFrom = scheduledPublishTime;
          scheduledPublishTime = nowSec + 60 * 60; // Move past / <10m posts to +1 hr
        }
        if (scheduledPublishTime > maxSec) {
          res.status(400).json({
            step: 'finish',
            videoId,
            error: 'Reel scheduled time exceeds Facebook’s 29-day API scheduling limit.',
          });
          return;
        }
      }

      const finishRes = await postGraphForm<{
        success?: boolean;
        post_id?: string;
        message?: string;
      }>(`/${pageId}/video_reels`, pageAccessToken, {
        upload_phase: 'finish',
        video_id: videoId,
        video_state: videoState,
        ...(scheduledPublishTime !== undefined
          ? { scheduled_publish_time: String(scheduledPublishTime) }
          : {}),
        ...(description ? { description } : {}),
      });

      if (!finishRes.ok) {
        res.status(finishRes.status >= 500 ? 500 : 400).json({
          step: 'finish',
          videoId,
          error: finishRes.message,
        });
        return;
      }

      let permalinkUrl: string | undefined;
      try {
        const infoRes = await fetchGraphJson<{ permalink_url?: string }>(
          `/${encodeURIComponent(videoId)}?fields=permalink_url`,
          pageAccessToken
        );
        if (infoRes.ok) {
          permalinkUrl = extractSafePermalink(infoRes.data.permalink_url);
        }
      } catch {
        permalinkUrl = undefined;
      }

      res.json({
        ok: true,
        videoId,
        pageId,
        pageName,
        videoState,
        scheduledPublishTime: scheduledPublishTime ?? null,
        scheduledAdjustedFrom: scheduledAdjustedFrom ?? null,
        objectKey,
        permalinkUrl: permalinkUrl ?? null,
        sealedToken: updatedSealedToken,
        tokenHint: updatedTokenHint,
        success: Boolean(finishRes.data.success ?? true),
      });
    }
  );

  // Fetch an individual Page's Reels and published posts with views, engagement & restrictions
  type PagePostRestrictionStatus =
    | 'none'
    | 'restricted'
    | 'copyright'
    | 'hidden'
    | 'draft'
    | 'processing'
    | 'error';

  interface NormalizedPagePostItem {
    id: string;
    type: 'reel' | 'video' | 'post';
    caption: string;
    createdTime: string;
    thumbnailUrl?: string;
    permalinkUrl?: string;
    durationSec?: number;
    views: number | null;
    viewsLabel?: string;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    isPublished: boolean;
    isHidden: boolean;
    isExpired: boolean;
    restrictionStatus: PagePostRestrictionStatus;
    restrictions: string[];
  }

  function sanitizeGraphCursor(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 600) return null;
    if (!/^[A-Za-z0-9._\-=:+/]+$/.test(trimmed)) return null;
    return trimmed;
  }

  function sanitizeSafeHttpsUrl(raw: unknown, maxLen = 1000): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('https://') || trimmed.length > maxLen) return undefined;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') return undefined;
      return parsed.toString();
    } catch {
      return undefined;
    }
  }

  function parseNumericSummaryCount(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, Math.round(raw));
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as { summary?: { total_count?: unknown }; count?: unknown };
      if (typeof rec.summary?.total_count === 'number' && Number.isFinite(rec.summary.total_count)) {
        return Math.max(0, Math.round(rec.summary.total_count));
      }
      if (typeof rec.count === 'number' && Number.isFinite(rec.count)) {
        return Math.max(0, Math.round(rec.count));
      }
    }
    return null;
  }

  function extractReelStatusRestrictions(statusObj: unknown): {
    restrictionStatus: PagePostRestrictionStatus;
    restrictions: string[];
    isPublished: boolean;
  } {
    const restrictions: string[] = [];
    let isPublished = true;
    let severity: PagePostRestrictionStatus = 'none';

    const bump = (next: PagePostRestrictionStatus) => {
      const rank: Record<PagePostRestrictionStatus, number> = {
        none: 0,
        processing: 1,
        draft: 2,
        hidden: 3,
        restricted: 4,
        copyright: 5,
        error: 6,
      };
      if (rank[next] > rank[severity]) severity = next;
    };

    if (statusObj && typeof statusObj === 'object') {
      const st = statusObj as {
        video_status?: string;
        copyright_check_status?: { status?: string; matches_found?: boolean };
        uploading_phase?: { status?: string; errors?: { message?: string }[] };
        processing_phase?: { status?: string; errors?: { message?: string }[] };
        publishing_phase?: {
          status?: string;
          publish_status?: string;
          errors?: { message?: string }[];
        };
      };

      const vs = typeof st.video_status === 'string' ? st.video_status.toLowerCase() : '';
      if (vs === 'processing') {
        restrictions.push('Processing on Facebook');
        bump('processing');
      } else if (vs === 'expired') {
        restrictions.push('Video expired on Facebook');
        bump('restricted');
      } else if (vs === 'error') {
        restrictions.push('Video processing error');
        bump('error');
      }

      if (st.copyright_check_status?.matches_found === true) {
        restrictions.push('Copyright match detected');
        bump('copyright');
      }

      const pubPhaseStatus = String(st.publishing_phase?.publish_status ?? '').toLowerCase();
      if (pubPhaseStatus === 'draft') {
        isPublished = false;
        restrictions.push('Saved as draft (not public)');
        bump('draft');
      } else if (pubPhaseStatus === 'scheduled') {
        isPublished = false;
        restrictions.push('Scheduled (not published yet)');
        bump('draft');
      } else if (pubPhaseStatus === 'error') {
        isPublished = false;
        restrictions.push('Publishing failed');
        bump('error');
      }

      const phaseErrors = [
        ...(Array.isArray(st.uploading_phase?.errors) ? st.uploading_phase.errors : []),
        ...(Array.isArray(st.processing_phase?.errors) ? st.processing_phase.errors : []),
        ...(Array.isArray(st.publishing_phase?.errors) ? st.publishing_phase.errors : []),
      ];
      for (const err of phaseErrors.slice(0, 2)) {
        if (err && typeof err.message === 'string' && err.message.trim()) {
          restrictions.push(err.message.trim().slice(0, 140));
          bump('error');
        }
      }
    }

    return { restrictionStatus: severity, restrictions, isPublished };
  }

  async function fetchVideoViews(
    videoId: string,
    pageToken: string
  ): Promise<{ views: number | null; label?: string }> {
    const res = await fetchGraphJson<InsightsListResponse>(
      `/${encodeURIComponent(videoId)}/video_insights?metric=blue_reels_play_count,fb_reels_total_plays,total_video_views`,
      pageToken
    );

    if (res.ok && Array.isArray(res.data.data)) {
      let best: { views: number; label: string } | null = null;
      for (const metric of res.data.data) {
        const val = extractLatestInsightNumber(metric);
        if (val === null) continue;
        const label =
          metric.name === 'fb_reels_total_plays'
            ? 'Total plays'
            : metric.name === 'blue_reels_play_count'
            ? 'Plays'
            : 'Views';
        if (!best || val > best.views) {
          best = { views: val, label };
        }
      }
      if (best) return best;
    }

    // Fallback individually in case one metric name is rejected for this video type
    const fallbackMetrics: [string, string][] = [
      ['blue_reels_play_count', 'Plays'],
      ['total_video_views', 'Views'],
    ];
    for (const [metric, label] of fallbackMetrics) {
      const single = await fetchGraphJson<InsightsListResponse>(
        `/${encodeURIComponent(videoId)}/video_insights?metric=${metric}`,
        pageToken
      );
      if (single.ok && Array.isArray(single.data.data)) {
        const entry = single.data.data.find((m) => m.name === metric);
        const val = extractLatestInsightNumber(entry);
        if (val !== null) return { views: val, label };
      }
    }

    return { views: null };
  }

  async function fetchPostViews(
    postId: string,
    pageToken: string
  ): Promise<{ views: number | null; label?: string }> {
    const res = await fetchGraphJson<InsightsListResponse>(
      `/${encodeURIComponent(postId)}/insights?metric=post_media_view,post_total_media_view_unique`,
      pageToken
    );

    if (res.ok && Array.isArray(res.data.data)) {
      const mediaView = extractLatestInsightNumber(
        res.data.data.find((m) => m.name === 'post_media_view')
      );
      if (mediaView !== null) return { views: mediaView, label: 'Views' };
      const uniqueView = extractLatestInsightNumber(
        res.data.data.find((m) => m.name === 'post_total_media_view_unique')
      );
      if (uniqueView !== null) return { views: uniqueView, label: 'Viewers' };
    }

    const fallbackMetrics: [string, string][] = [
      ['post_media_view', 'Views'],
      ['post_total_media_view_unique', 'Viewers'],
      ['post_video_views', 'Video views'],
    ];
    for (const [metric, label] of fallbackMetrics) {
      const single = await fetchGraphJson<InsightsListResponse>(
        `/${encodeURIComponent(postId)}/insights?metric=${metric}`,
        pageToken
      );
      if (single.ok && Array.isArray(single.data.data)) {
        const entry = single.data.data.find((m) => m.name === metric);
        const val = extractLatestInsightNumber(entry);
        if (val !== null) return { views: val, label };
      }
    }

    return { views: null };
  }

  app.post(
    '/api/meta/page-posts',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.uid as string;
      const fbUserId = isValidMetaId(req.body?.fbUserId);
      const pageId = isValidMetaPageId(req.body?.fbPageId);
      if (!pageId) {
        res.status(400).json({ error: 'Invalid Facebook Page ID.' });
        return;
      }

      const rawFilter = req.body?.filter;
      const filter: 'all' | 'reels' | 'posts' =
        rawFilter === 'reels' || rawFilter === 'posts' ? rawFilter : 'all';
      const rawLimit = Number(req.body?.limit);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(50, Math.round(rawLimit)))
        : 25;
      const reelsCursor = sanitizeGraphCursor(req.body?.reelsCursor);
      const postsCursor = sanitizeGraphCursor(req.body?.postsCursor);

      let accessToken: string | null = null;
      if (fbUserId) {
        sweepExpiredAccountTokens();
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          accessToken = cached.accessToken;
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            accessToken = unsealed;
          }
        }
      }

      if (!accessToken) {
        res.status(401).json({
          tokenIssue: true,
          error:
            'No active stored token found for this account. Reconnect this account in Accounts to inspect Page posts.',
        });
        return;
      }

      // Resolve Page Access Token
      let pageAccessToken: string | null = null;
      let pageName = 'Facebook Page';
      const directPageRes = await fetchGraphJson<{
        id?: string;
        name?: string;
        access_token?: string;
      }>(`/${pageId}?fields=id,name,access_token`, accessToken);

      if (directPageRes.ok && directPageRes.data.access_token) {
        pageAccessToken = directPageRes.data.access_token;
        pageName = String(directPageRes.data.name ?? pageName).slice(0, 120);
      } else {
        const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
          '/me?fields=id,name',
          accessToken
        );
        if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
          pageAccessToken = accessToken;
          pageName = String(mePageRes.data.name ?? pageName).slice(0, 120);
        } else {
          const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
          if (isTokenErr && fbUserId) {
            accountTokenVault.delete(`${uid}:${fbUserId}`);
          }
          res.status(isTokenErr ? 401 : 400).json({
            tokenIssue: isTokenErr || directPageRes.ok,
            error: directPageRes.ok
              ? 'Could not retrieve a Page access token for this Page.'
              : directPageRes.message,
          });
          return;
        }
      }

      const warnings: string[] = [];
      let nextReelsCursor: string | null = null;
      let nextPostsCursor: string | null = null;

      type RawReelItem = {
        id?: string;
        description?: string;
        created_time?: string;
        permalink_url?: string;
        picture?: string;
        length?: number;
        views?: number;
        status?: unknown;
        likes?: unknown;
        comments?: unknown;
      };
      type RawPostItem = {
        id?: string;
        message?: string;
        story?: string;
        created_time?: string;
        permalink_url?: string;
        full_picture?: string;
        is_published?: boolean;
        is_hidden?: boolean;
        is_expired?: boolean;
        status_type?: string;
        likes?: unknown;
        comments?: unknown;
        shares?: { count?: number };
        attachments?: {
          data?: {
            type?: string;
            media_type?: string;
            title?: string;
            target?: { id?: string };
          }[];
        };
      };

      const fetchReelsList = async (): Promise<RawReelItem[]> => {
        if (filter === 'posts') return [];
        if (reelsCursor === null && (req.body?.reelsCursor === '' || req.body?.reelsDone === true)) {
          return [];
        }
        const afterPart = reelsCursor ? `&after=${encodeURIComponent(reelsCursor)}` : '';
        const primaryFields =
          'id,description,created_time,permalink_url,picture,length,status,views,likes.limit(0).summary(true),comments.limit(0).summary(true)';
        const fallbackFields = 'id,description,created_time,permalink_url,picture,length,status';

        let rRes = await fetchGraphJson<{
          data?: RawReelItem[];
          paging?: { cursors?: { after?: string }; next?: string };
        }>(
          `/${encodeURIComponent(pageId)}/video_reels?fields=${primaryFields}&limit=${limit}${afterPart}`,
          pageAccessToken as string
        );

        if (!rRes.ok) {
          rRes = await fetchGraphJson<{
            data?: RawReelItem[];
            paging?: { cursors?: { after?: string }; next?: string };
          }>(
            `/${encodeURIComponent(pageId)}/video_reels?fields=${fallbackFields}&limit=${limit}${afterPart}`,
            pageAccessToken as string
          );
        }

        if (!rRes.ok) {
          warnings.push(`Could not load Reels: ${rRes.message}`);
          return [];
        }

        if (rRes.data.paging?.next && rRes.data.paging?.cursors?.after) {
          nextReelsCursor = sanitizeGraphCursor(rRes.data.paging.cursors.after);
        }
        return Array.isArray(rRes.data.data) ? rRes.data.data : [];
      };

      const fetchPostsList = async (): Promise<RawPostItem[]> => {
        if (filter === 'reels') return [];
        if (postsCursor === null && (req.body?.postsCursor === '' || req.body?.postsDone === true)) {
          return [];
        }
        const afterPart = postsCursor ? `&after=${encodeURIComponent(postsCursor)}` : '';
        const primaryFields =
          'id,message,story,created_time,permalink_url,full_picture,is_published,is_hidden,is_expired,status_type,likes.limit(0).summary(true),comments.limit(0).summary(true),shares,attachments{type,media_type,title,target{id}}';
        const fallbackFields =
          'id,message,story,created_time,permalink_url,full_picture,is_published,is_hidden,is_expired,status_type';

        let pRes = await fetchGraphJson<{
          data?: RawPostItem[];
          paging?: { cursors?: { after?: string }; next?: string };
        }>(
          `/${encodeURIComponent(pageId)}/published_posts?fields=${primaryFields}&limit=${limit}${afterPart}`,
          pageAccessToken as string
        );

        if (!pRes.ok) {
          pRes = await fetchGraphJson<{
            data?: RawPostItem[];
            paging?: { cursors?: { after?: string }; next?: string };
          }>(
            `/${encodeURIComponent(pageId)}/published_posts?fields=${fallbackFields}&limit=${limit}${afterPart}`,
            pageAccessToken as string
          );
        }

        if (!pRes.ok) {
          warnings.push(`Could not load Page posts: ${pRes.message}`);
          return [];
        }

        if (pRes.data.paging?.next && pRes.data.paging?.cursors?.after) {
          nextPostsCursor = sanitizeGraphCursor(pRes.data.paging.cursors.after);
        }
        return Array.isArray(pRes.data.data) ? pRes.data.data : [];
      };

      const [rawReels, rawPosts] = await Promise.all([fetchReelsList(), fetchPostsList()]);

      // Normalize Reels with views & restriction status
      const reelIds = new Set<string>();
      const normalizedReels = await mapWithConcurrency(
        rawReels.filter((r) => Boolean(r && r.id)),
        6,
        async (r): Promise<NormalizedPagePostItem> => {
          const rid = String(r.id);
          reelIds.add(rid);
          const statusInfo = extractReelStatusRestrictions(r.status);
          let views: number | null =
            typeof r.views === 'number' && Number.isFinite(r.views)
              ? Math.max(0, Math.round(r.views))
              : null;
          let viewsLabel: string | undefined = views !== null ? 'Views' : undefined;

          if (views === null) {
            const vRes = await fetchVideoViews(rid, pageAccessToken as string);
            views = vRes.views;
            viewsLabel = vRes.label;
          }

          return {
            id: rid,
            type: 'reel',
            caption: String(r.description ?? '').trim().slice(0, 400),
            createdTime: typeof r.created_time === 'string' ? r.created_time : '',
            thumbnailUrl: sanitizeSafeHttpsUrl(r.picture),
            permalinkUrl: extractSafePermalink(r.permalink_url),
            durationSec:
              typeof r.length === 'number' && Number.isFinite(r.length)
                ? Math.max(0, Math.round(r.length))
                : undefined,
            views,
            viewsLabel,
            likes: parseNumericSummaryCount(r.likes),
            comments: parseNumericSummaryCount(r.comments),
            shares: null,
            isPublished: statusInfo.isPublished,
            isHidden: false,
            isExpired: false,
            restrictionStatus: statusInfo.restrictionStatus,
            restrictions: statusInfo.restrictions,
          };
        }
      );

      // Deduplicate feed posts that correspond to an already-fetched Reel
      const filteredRawPosts = rawPosts.filter((p) => {
        if (!p || !p.id) return false;
        const targetId = p.attachments?.data?.[0]?.target?.id;
        if (targetId && reelIds.has(String(targetId))) return false;
        return true;
      });

      const normalizedPosts = await mapWithConcurrency(
        filteredRawPosts,
        6,
        async (p): Promise<NormalizedPagePostItem> => {
          const pid = String(p.id);
          const attachment = p.attachments?.data?.[0];
          const mediaType = String(attachment?.media_type ?? attachment?.type ?? '').toLowerCase();
          const isVideo =
            mediaType.includes('video') ||
            String(p.status_type ?? '').toLowerCase().includes('video');

          const isPublished = p.is_published !== false;
          const isHidden = p.is_hidden === true;
          const isExpired = p.is_expired === true;

          const restrictions: string[] = [];
          let restrictionStatus: PagePostRestrictionStatus = 'none';
          if (isExpired) {
            restrictions.push('Post has expired');
            restrictionStatus = 'restricted';
          }
          if (isHidden) {
            restrictions.push('Hidden from Page timeline');
            if (restrictionStatus === 'none') restrictionStatus = 'hidden';
          }
          if (!isPublished) {
            restrictions.push('Unpublished / Draft');
            if (restrictionStatus === 'none') restrictionStatus = 'draft';
          }

          let viewsRes = await fetchPostViews(pid, pageAccessToken as string);
          if (viewsRes.views === null && isVideo && attachment?.target?.id) {
            viewsRes = await fetchVideoViews(String(attachment.target.id), pageAccessToken as string);
          }

          const caption = String(p.message ?? p.story ?? attachment?.title ?? '')
            .trim()
            .slice(0, 400);

          return {
            id: pid,
            type: isVideo ? 'video' : 'post',
            caption,
            createdTime: typeof p.created_time === 'string' ? p.created_time : '',
            thumbnailUrl: sanitizeSafeHttpsUrl(p.full_picture),
            permalinkUrl: extractSafePermalink(p.permalink_url),
            views: viewsRes.views,
            viewsLabel: viewsRes.label,
            likes: parseNumericSummaryCount(p.likes),
            comments: parseNumericSummaryCount(p.comments),
            shares:
              typeof p.shares?.count === 'number' && Number.isFinite(p.shares.count)
                ? Math.max(0, Math.round(p.shares.count))
                : null,
            isPublished,
            isHidden,
            isExpired,
            restrictionStatus,
            restrictions,
          };
        }
      );

      const items = [...normalizedReels, ...normalizedPosts].sort((a, b) => {
        const ta = a.createdTime ? Date.parse(a.createdTime) : 0;
        const tb = b.createdTime ? Date.parse(b.createdTime) : 0;
        return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
      });

      const missingViewsCount = items.filter((i) => i.views === null).length;
      if (items.length > 0 && missingViewsCount === items.length) {
        warnings.push(
          'View metrics could not be read from Meta for these posts. Ensure your token includes read_insights and pages_read_engagement permissions.'
        );
      }

      res.json({
        ok: true,
        pageId,
        pageName,
        items,
        nextReelsCursor,
        nextPostsCursor,
        hasMore: Boolean(nextReelsCursor || nextPostsCursor),
        warnings,
      });
    }
  );

  // Schedule a Page photo post natively on Facebook using an image uploaded to Cloudflare R2
  app.post(
    '/api/meta/photos/schedule',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      if (!config) {
        res.status(503).json({
          r2NotConfigured: true,
          missing,
          error: `Cloudflare R2 is not configured yet. Missing: ${missing.join(', ')}.`,
        });
        return;
      }

      const uid = req.uid as string;
      const pageId = isValidMetaPageId(req.body?.pageId);
      if (!pageId) {
        res.status(400).json({
          error: 'Selected page is missing a valid numeric Facebook Page ID. Sync your account first.',
        });
        return;
      }

      const objectKey = isSafeR2ObjectKey(uid, req.body?.objectKey, 'images');
      if (!objectKey) {
        res.status(400).json({ error: 'Invalid uploaded image reference.' });
        return;
      }

      const rawScheduled = Number(req.body?.scheduledPublishTime);
      const nowSec = Math.floor(Date.now() / 1000);
      const minSec = nowSec + 10 * 60; // Meta requires >= 10 min in future
      const maxSec = nowSec + 29 * 24 * 60 * 60; // Safe inside Meta's 30-day API scheduling cap
      if (!Number.isInteger(rawScheduled) || rawScheduled < minSec || rawScheduled > maxSec) {
        res.status(400).json({
          error: 'Scheduled time must be between 10 minutes and 29 days from now.',
        });
        return;
      }

      const rawMessage = typeof req.body?.message === 'string' ? req.body.message : '';
      const message = rawMessage.trim().slice(0, 2200);

      const fbUserId = isValidMetaId(req.body?.fbUserId);
      let accessToken: string | null = null;
      if (fbUserId) {
        sweepExpiredAccountTokens();
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          accessToken = cached.accessToken;
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            accessToken = unsealed;
          }
        }
      }

      if (!accessToken) {
        res.status(401).json({
          tokenIssue: true,
          error: 'No active stored token found for this account. Reconnect in Accounts and try again.',
        });
        return;
      }

      // Resolve Page Access Token (Meta requires Page token for published=false scheduling)
      let pageAccessToken: string | null = null;
      let pageName = 'Facebook Page';

      const directPageRes = await fetchGraphJson<{
        id?: string;
        name?: string;
        access_token?: string;
      }>(`/${pageId}?fields=id,name,access_token`, accessToken);

      if (directPageRes.ok && directPageRes.data.access_token) {
        pageAccessToken = directPageRes.data.access_token;
        pageName = String(directPageRes.data.name ?? pageName).slice(0, 120);
      } else {
        const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
          '/me?fields=id,name',
          accessToken
        );
        if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
          pageAccessToken = accessToken;
          pageName = String(mePageRes.data.name ?? pageName).slice(0, 120);
        } else {
          const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
          if (isTokenErr && fbUserId) {
            accountTokenVault.delete(`${uid}:${fbUserId}`);
          }
          res.status(isTokenErr ? 401 : 400).json({
            tokenIssue: isTokenErr || directPageRes.ok,
            error: directPageRes.ok
              ? 'Could not retrieve a Page access token for this Page. Ensure pages_manage_posts permission is granted.'
              : directPageRes.message,
          });
          return;
        }
      }

      let fileUrl: string;
      const s3 = getR2Client(config);
      if (config.publicBaseUrl) {
        fileUrl = `${config.publicBaseUrl}/${encodeObjectKeyPath(objectKey)}`;
      } else {
        try {
          fileUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({
              Bucket: config.bucketName,
              Key: objectKey,
            }),
            { expiresIn: R2_PRESIGN_GET_EXPIRES_SEC }
          );
        } catch {
          res.status(500).json({
            error: 'Could not generate a Cloudflare R2 download URL for Facebook.',
          });
          return;
        }
      }

      const photoRes = await postGraphForm<{
        id?: string;
        post_id?: string;
      }>(`/${encodeURIComponent(pageId)}/photos`, pageAccessToken, {
        url: fileUrl,
        published: 'false',
        scheduled_publish_time: String(rawScheduled),
        ...(message ? { message } : {}),
      });

      if (!photoRes.ok) {
        res.status(photoRes.status >= 500 ? 502 : 400).json({
          tokenIssue: isMetaTokenIssueCode(photoRes.code),
          error: photoRes.message,
        });
        return;
      }

      // Immediately delete temporary image from R2 once Meta has downloaded & scheduled it
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: config.bucketName,
            Key: objectKey,
          })
        );
      } catch {
        // Best-effort cleanup
      }

      res.json({
        ok: true,
        photoId: photoRes.data.id ? String(photoRes.data.id) : null,
        postId: photoRes.data.post_id ? String(photoRes.data.post_id) : null,
        pageId,
        pageName,
        scheduledPublishTime: rawScheduled,
      });
    }
  );

  // =========================================================================
  // Server-backed Image Post queue (persisted in Cloudflare R2)
  // User uploads images -> enqueue once -> backend slowly schedules each
  // photo on Facebook with backoff on rate limits -> deletes each image from
  // R2 immediately after Facebook confirms it.
  // =========================================================================

  type PhotoQueueItemStatus = 'pending' | 'scheduled' | 'error';
  type PhotoQueueJobStatus =
    | 'queued'
    | 'processing'
    | 'rate_limited'
    | 'needs_token'
    | 'completed'
    | 'completed_with_errors';

  interface PhotoQueueItemRecord {
    id: string;
    fileName: string;
    objectKey: string; // Cleared once deleted from R2
    message: string;
    scheduledPublishTime: number;
    adjustedFrom?: number;
    status: PhotoQueueItemStatus;
    attempts: number;
    postId?: string | null;
    photoId?: string | null;
    error?: string;
    completedAt?: number;
  }

  interface PhotoQueueJobRecord {
    jobId: string;
    ownerUid: string;
    fbUserId: string;
    pageId: string;
    pageName: string;
    sealedPageToken: string; // AES-256-GCM sealed with AAD; wiped when job finishes
    status: PhotoQueueJobStatus;
    createdAt: number;
    updatedAt: number;
    completedAt?: number;
    nextAttemptAt: number;
    processingUntil: number;
    rateLimitMessage?: string;
    items: PhotoQueueItemRecord[];
  }

  const activePhotoJobKeys = new Set<string>();

  function isValidPhotoJobId(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^[a-zA-Z0-9_-]{8,80}$/.test(trimmed) ? trimmed : null;
  }

  function isMetaRateLimitOrTransient(status: number, code?: number): boolean {
    if (status === 429 || status >= 500) return true;
    return code === 4 || code === 17 || code === 32 || code === 368 || code === 613 || code === 80001;
  }

  function photoJobR2Key(uid: string, jobId: string): string {
    return `${PHOTO_JOB_PREFIX}${uid}/${jobId}.json`;
  }

  function toPublicPhotoJob(job: PhotoQueueJobRecord) {
    const scheduledCount = job.items.filter((i) => i.status === 'scheduled').length;
    const pendingCount = job.items.filter((i) => i.status === 'pending').length;
    const errorCount = job.items.filter((i) => i.status === 'error').length;
    return {
      jobId: job.jobId,
      pageId: job.pageId,
      pageName: job.pageName,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt ?? null,
      nextAttemptAt: job.nextAttemptAt,
      processingUntil: job.processingUntil ?? 0,
      rateLimitMessage: job.rateLimitMessage ?? null,
      totalCount: job.items.length,
      scheduledCount,
      pendingCount,
      errorCount,
      items: job.items.map((i) => ({
        id: i.id,
        fileName: i.fileName,
        message: i.message,
        scheduledPublishTime: i.scheduledPublishTime,
        adjustedFrom: i.adjustedFrom ?? null,
        status: i.status,
        attempts: i.attempts,
        postId: i.postId ?? null,
        photoId: i.photoId ?? null,
        error: i.error ?? null,
        completedAt: i.completedAt ?? null,
      })),
    };
  }

  async function readR2Json<T>(
    s3: S3Client,
    bucketName: string,
    key: string
  ): Promise<T | null> {
    try {
      const out = await s3.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
      const raw = await out.Body?.transformToString('utf-8');
      if (!raw) return null;
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async function writeR2Json(
    s3: S3Client,
    bucketName: string,
    key: string,
    payload: unknown
  ): Promise<void> {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: JSON.stringify(payload),
        ContentType: 'application/json; charset=utf-8',
      })
    );
  }

  async function deleteR2ObjectSafe(
    s3: S3Client,
    bucketName: string,
    key: string
  ): Promise<void> {
    if (!key) return;
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
    } catch {
      // Best-effort cleanup
    }
  }

  function delayMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function processPhotoJobByKey(
    s3: S3Client,
    config: R2Config,
    jobKey: string,
    maxItemsPerRun: number,
    options?: { force?: boolean }
  ): Promise<{
    job: PhotoQueueJobRecord | null;
    processed: number;
    rateLimited: boolean;
  }> {
    if (activePhotoJobKeys.has(jobKey)) {
      const current = await readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, jobKey);
      return { job: current, processed: 0, rateLimited: false };
    }

    activePhotoJobKeys.add(jobKey);
    try {
      const job = await readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, jobKey);
      if (!job || !job.jobId || !job.ownerUid || !Array.isArray(job.items)) {
        return { job: null, processed: 0, rateLimited: false };
      }

      const now = Date.now();

      // Auto-purge finished manifests older than 14 days
      if (
        (job.status === 'completed' || job.status === 'completed_with_errors') &&
        job.completedAt &&
        now - job.completedAt > PHOTO_JOB_TTL_MS
      ) {
        await deleteR2ObjectSafe(s3, config.bucketName, jobKey);
        return { job: null, processed: 0, rateLimited: false };
      }

      // Skip terminal jobs or paused jobs waiting on backoff / user reconnect
      if (
        job.status === 'completed' ||
        job.status === 'completed_with_errors' ||
        job.status === 'needs_token'
      ) {
        return { job, processed: 0, rateLimited: false };
      }
      if (!options?.force && job.nextAttemptAt > now) {
        return { job, processed: 0, rateLimited: job.status === 'rate_limited' };
      }
      if (!options?.force && job.processingUntil > now) {
        return { job, processed: 0, rateLimited: false };
      }

      const pendingIndices = job.items
        .map((it, idx) => (it.status === 'pending' ? idx : -1))
        .filter((idx) => idx >= 0);

      if (pendingIndices.length === 0) {
        const hasErrors = job.items.some((i) => i.status === 'error');
        job.status = hasErrors ? 'completed_with_errors' : 'completed';
        job.completedAt = now;
        job.updatedAt = now;
        job.processingUntil = 0;
        job.sealedPageToken = '';
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 0, rateLimited: false };
      }

      // Unseal encrypted Page Access Token
      const pageAccessToken = unsealWithAad(
        `photo-job:${job.ownerUid}:${job.jobId}`,
        job.sealedPageToken,
        4096
      );
      if (!pageAccessToken) {
        job.status = 'needs_token';
        job.rateLimitMessage =
          'Saved Page token could not be decrypted (key rotated or expired). Click Resume & Reconnect to finish remaining images.';
        job.processingUntil = 0;
        job.updatedAt = now;
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 0, rateLimited: false };
      }

      // Claim short lease
      job.status = 'processing';
      job.processingUntil = now + PHOTO_JOB_LEASE_MS;
      job.rateLimitMessage = undefined;
      job.updatedAt = now;
      await writeR2Json(s3, config.bucketName, jobKey, job);

      let processed = 0;
      let rateLimited = false;

      for (let p = 0; p < pendingIndices.length && processed < maxItemsPerRun; p++) {
        const idx = pendingIndices[p];
        const item = job.items[idx];
        const nowSec = Math.floor(Date.now() / 1000);
        const minMetaSec = nowSec + 10 * 60; // Strict 10-minute minimum rule
        const maxMetaSec = nowSec + 29 * 24 * 60 * 60;

        let targetSec = item.scheduledPublishTime;
        if (targetSec < minMetaSec) {
          // Any post under 10 min or already in the past moves safely to 1 hour from now
          if (!item.adjustedFrom) item.adjustedFrom = targetSec;
          targetSec = nowSec + 60 * 60;
          item.scheduledPublishTime = targetSec;
        }

        if (targetSec > maxMetaSec) {
          item.status = 'error';
          item.error = 'Scheduled time exceeds Facebook’s 29-day API scheduling limit.';
          item.completedAt = Date.now();
          await deleteR2ObjectSafe(s3, config.bucketName, item.objectKey);
          item.objectKey = '';
          processed += 1;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          continue;
        }

        if (!isSafeR2ObjectKey(job.ownerUid, item.objectKey, 'images')) {
          item.status = 'error';
          item.error = 'Queued image file reference is no longer valid.';
          item.objectKey = '';
          item.completedAt = Date.now();
          processed += 1;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          continue;
        }

        let fileUrl: string;
        if (config.publicBaseUrl) {
          fileUrl = `${config.publicBaseUrl}/${encodeObjectKeyPath(item.objectKey)}`;
        } else {
          try {
            fileUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({
                Bucket: config.bucketName,
                Key: item.objectKey,
              }),
              { expiresIn: R2_PRESIGN_GET_EXPIRES_SEC }
            );
          } catch {
            // Transient R2 signing error — keep image & retry later
            item.attempts += 1;
            const waitMs = Math.min(15 * 60 * 1000, 60 * 1000 * Math.pow(2, item.attempts - 1));
            job.status = 'rate_limited';
            job.nextAttemptAt = Date.now() + waitMs;
            job.rateLimitMessage = 'Temporary storage error while reading image. Retrying automatically.';
            rateLimited = true;
            break;
          }
        }

        const photoRes = await postGraphForm<{ id?: string; post_id?: string }>(
          `/${encodeURIComponent(job.pageId)}/photos`,
          pageAccessToken,
          {
            url: fileUrl,
            published: 'false',
            scheduled_publish_time: String(targetSec),
            ...(item.message ? { message: item.message } : {}),
          }
        );

        item.attempts += 1;
        processed += 1;

        if (photoRes.ok) {
          item.status = 'scheduled';
          item.photoId = photoRes.data.id ? String(photoRes.data.id) : null;
          item.postId = photoRes.data.post_id ? String(photoRes.data.post_id) : null;
          item.error = undefined;
          item.completedAt = Date.now();
          // Immediately delete image from R2 once Facebook accepts & schedules it
          await deleteR2ObjectSafe(s3, config.bucketName, item.objectKey);
          item.objectKey = '';
        } else if (isMetaTokenIssueCode(photoRes.code)) {
          // Keep image safely in R2 so user can reconnect & resume
          job.status = 'needs_token';
          job.rateLimitMessage = photoRes.message;
          job.processingUntil = 0;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          return { job, processed, rateLimited: false };
        } else if (isMetaRateLimitOrTransient(photoRes.status, photoRes.code)) {
          if (item.attempts >= PHOTO_JOB_MAX_ATTEMPTS) {
            item.status = 'error';
            item.error = photoRes.message;
            item.completedAt = Date.now();
            await deleteR2ObjectSafe(s3, config.bucketName, item.objectKey);
            item.objectKey = '';
          } else {
            // Keep image safely in R2 and back off exponentially
            const waitMs = Math.min(30 * 60 * 1000, 60 * 1000 * Math.pow(2, item.attempts - 1));
            job.status = 'rate_limited';
            job.nextAttemptAt = Date.now() + waitMs;
            job.rateLimitMessage = `Facebook rate limit or temporary pause (${photoRes.message}). Retrying automatically.`;
            job.processingUntil = 0;
            job.updatedAt = Date.now();
            await writeR2Json(s3, config.bucketName, jobKey, job);
            rateLimited = true;
            return { job, processed, rateLimited };
          }
        } else {
          // Permanent item error — remove broken image from R2 and continue batch
          item.status = 'error';
          item.error = photoRes.message;
          item.completedAt = Date.now();
          await deleteR2ObjectSafe(s3, config.bucketName, item.objectKey);
          item.objectKey = '';
        }

        // Persist progress after every single item so nothing is ever double-scheduled
        const stillPending = job.items.some((i) => i.status === 'pending');
        if (!stillPending) {
          const hasErrors = job.items.some((i) => i.status === 'error');
          job.status = hasErrors ? 'completed_with_errors' : 'completed';
          job.completedAt = Date.now();
          job.sealedPageToken = '';
          job.processingUntil = 0;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          break;
        } else {
          job.processingUntil = Date.now() + PHOTO_JOB_LEASE_MS;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
        }

        if (p < pendingIndices.length - 1 && processed < maxItemsPerRun) {
          await delayMs(PHOTO_JOB_SPACING_MS);
        }
      }

      // Release lease cleanly if items are still waiting for the next tick
      if (job.items.some((i) => i.status === 'pending') && job.status === 'processing') {
        job.status = 'queued';
        job.processingUntil = 0;
        job.nextAttemptAt = Date.now() + 2500;
        job.updatedAt = Date.now();
        await writeR2Json(s3, config.bucketName, jobKey, job);
      }

      return { job, processed, rateLimited };
    } catch (err) {
      // Never leave a job orphaned in 'processing' if an unexpected error occurs
      try {
        const current = await readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, jobKey);
        if (current && current.status === 'processing') {
          current.status = 'rate_limited';
          current.processingUntil = 0;
          current.nextAttemptAt = Date.now() + 60_000;
          current.rateLimitMessage =
            err instanceof Error && err.message
              ? `Temporary error (${err.message.slice(0, 140)}). Retrying shortly.`
              : 'Temporary error while processing photo queue. Retrying shortly.';
          current.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, current);
          return { job: current, processed: 0, rateLimited: true };
        }
      } catch {
        // Ignore secondary R2 recovery error
      }
      throw err;
    } finally {
      activePhotoJobKeys.delete(jobKey);
    }
  }

  // Enqueue a whole batch of already-uploaded R2 images for safe backend scheduling
  app.post(
    '/api/meta/photos/enqueue',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      if (!config) {
        res.status(503).json({
          r2NotConfigured: true,
          missing,
          error: `Cloudflare R2 is not configured yet. Missing: ${missing.join(', ')}.`,
        });
        return;
      }

      const uid = req.uid as string;
      const pageId = isValidMetaPageId(req.body?.pageId);
      if (!pageId) {
        res.status(400).json({
          error: 'Selected page is missing a valid numeric Facebook Page ID. Sync your account first.',
        });
        return;
      }

      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (rawItems.length === 0 || rawItems.length > MAX_PHOTO_JOB_ITEMS) {
        res.status(400).json({
          error: `Batch must contain between 1 and ${MAX_PHOTO_JOB_ITEMS} images.`,
        });
        return;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const minSec = nowSec + 10 * 60; // Strict 10-minute minimum lead time
      const oneHourFromNowSec = nowSec + 60 * 60; // Move past / <10m posts to +1 hour
      const maxSec = nowSec + 29 * 24 * 60 * 60;

      const validatedItems: PhotoQueueItemRecord[] = [];
      let autoMovedOffset = 0;
      for (let i = 0; i < rawItems.length; i++) {
        const entry = rawItems[i] as {
          objectKey?: unknown;
          fileName?: unknown;
          message?: unknown;
          scheduledPublishTime?: unknown;
        };
        const objectKey = isSafeR2ObjectKey(uid, entry?.objectKey, 'images');
        if (!objectKey) {
          res.status(400).json({ error: `Image #${i + 1} has an invalid upload reference.` });
          return;
        }
        const rawScheduled = Number(entry?.scheduledPublishTime);
        if (!Number.isInteger(rawScheduled) || rawScheduled <= 0) {
          res.status(400).json({
            error: `Image #${i + 1} has an invalid scheduled timestamp.`,
          });
          return;
        }

        let scheduledPublishTime = rawScheduled;
        let adjustedFrom: number | undefined;
        if (scheduledPublishTime < minSec) {
          adjustedFrom = scheduledPublishTime;
          scheduledPublishTime = oneHourFromNowSec + autoMovedOffset * 60;
          autoMovedOffset += 5;
        }

        if (scheduledPublishTime > maxSec) {
          res.status(400).json({
            error: `Image #${i + 1} scheduled time exceeds Facebook’s 29-day API limit.`,
          });
          return;
        }
        const fileName =
          typeof entry?.fileName === 'string' && entry.fileName.trim()
            ? entry.fileName.trim().slice(0, 120)
            : `image-${i + 1}.jpg`;
        const message =
          typeof entry?.message === 'string' ? entry.message.trim().slice(0, 2200) : '';

        validatedItems.push({
          id: `item_${i + 1}_${crypto.randomBytes(4).toString('hex')}`,
          fileName,
          objectKey,
          message,
          scheduledPublishTime,
          ...(adjustedFrom !== undefined ? { adjustedFrom } : {}),
          status: 'pending',
          attempts: 0,
        });
      }

      const fbUserId = isValidMetaId(req.body?.fbUserId);
      let accessToken: string | null = null;
      if (fbUserId) {
        sweepExpiredAccountTokens();
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          accessToken = cached.accessToken;
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            accessToken = unsealed;
          }
        }
      }

      if (!accessToken || !fbUserId) {
        res.status(401).json({
          tokenIssue: true,
          error: 'No active stored token found for this account. Reconnect in Accounts and try again.',
        });
        return;
      }

      // Resolve Page Access Token once up front so failures happen immediately
      let pageAccessToken: string | null = null;
      let pageName =
        typeof req.body?.pageName === 'string' && req.body.pageName.trim()
          ? req.body.pageName.trim().slice(0, 120)
          : 'Facebook Page';

      const directPageRes = await fetchGraphJson<{
        id?: string;
        name?: string;
        access_token?: string;
      }>(`/${pageId}?fields=id,name,access_token`, accessToken);

      if (directPageRes.ok && directPageRes.data.access_token) {
        pageAccessToken = directPageRes.data.access_token;
        pageName = String(directPageRes.data.name ?? pageName).slice(0, 120);
      } else {
        const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
          '/me?fields=id,name',
          accessToken
        );
        if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
          pageAccessToken = accessToken;
          pageName = String(mePageRes.data.name ?? pageName).slice(0, 120);
        } else {
          const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
          if (isTokenErr) {
            accountTokenVault.delete(`${uid}:${fbUserId}`);
          }
          res.status(isTokenErr ? 401 : 400).json({
            tokenIssue: isTokenErr || directPageRes.ok,
            error: directPageRes.ok
              ? 'Could not retrieve a Page access token for this Page. Ensure pages_manage_posts permission is granted.'
              : directPageRes.message,
          });
          return;
        }
      }

      const jobId = `pjob_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const sealedPageToken = sealWithAad(`photo-job:${uid}:${jobId}`, pageAccessToken);
      const now = Date.now();
      const job: PhotoQueueJobRecord = {
        jobId,
        ownerUid: uid,
        fbUserId,
        pageId,
        pageName,
        sealedPageToken,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        nextAttemptAt: 0,
        processingUntil: 0,
        items: validatedItems,
      };

      const s3 = getR2Client(config);
      const key = photoJobR2Key(uid, jobId);
      try {
        await writeR2Json(s3, config.bucketName, key, job);
      } catch {
        res.status(500).json({ error: 'Could not save scheduled queue job to Cloudflare R2.' });
        return;
      }

      // On long-lived Node servers kick off immediately in background; on Vercel serverless process the first photo right here on the warm lambda that just resolved the token
      let responseJob: PhotoQueueJobRecord = job;
      if (IS_SERVERLESS) {
        try {
          const initial = await processPhotoJobByKey(s3, config, key, 1);
          if (initial.job) responseJob = initial.job;
        } catch {
          // Recorded inside the job JSON; client polling will retry automatically
        }
      } else {
        void processPhotoJobByKey(s3, config, key, 2).catch(() => {
          // Errors are recorded inside the job JSON
        });
      }

      res.status(202).json({
        ok: true,
        persistentKeyConfigured: HAS_PERSISTENT_ENCRYPTION_KEY,
        cronConfigured: Boolean(process.env.CRON_SECRET?.trim()),
        job: toPublicPhotoJob(responseJob),
      });
    }
  );

  // List caller's own background photo queue jobs (strictly scoped by UID)
  app.get(
    '/api/meta/photos/jobs',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.json({ jobs: [], r2NotConfigured: true });
        return;
      }

      const uid = req.uid as string;
      const s3 = getR2Client(config);
      const prefix = `${PHOTO_JOB_PREFIX}${uid}/`;
      try {
        const listed = await s3.send(
          new ListObjectsV2Command({
            Bucket: config.bucketName,
            Prefix: prefix,
            MaxKeys: 50,
          })
        );
        const keys = (listed.Contents || [])
          .map((obj) => obj.Key)
          .filter((k): k is string => Boolean(k && k.endsWith('.json')));

        const now = Date.now();
        const jobs: ReturnType<typeof toPublicPhotoJob>[] = [];
        for (let i = 0; i < keys.length; i += 6) {
          const chunk = keys.slice(i, i + 6);
          const loaded = await Promise.all(
            chunk.map((key) =>
              readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, key).then((job) => ({
                key,
                job,
              }))
            )
          );
          for (const { key, job } of loaded) {
            if (!job || job.ownerUid !== uid) continue;
            if (
              (job.status === 'completed' || job.status === 'completed_with_errors') &&
              job.completedAt &&
              now - job.completedAt > PHOTO_JOB_TTL_MS
            ) {
              await deleteR2ObjectSafe(s3, config.bucketName, key);
              continue;
            }
            jobs.push(toPublicPhotoJob(job));
          }
        }

        jobs.sort((a, b) => b.createdAt - a.createdAt);
        res.json({
          jobs,
          cronConfigured: Boolean(process.env.CRON_SECRET?.trim()),
          persistentKeyConfigured: HAS_PERSISTENT_ENCRYPTION_KEY,
        });
      } catch {
        res.status(500).json({ error: 'Could not load scheduled photo queue jobs.' });
      }
    }
  );

  // Trigger a gentle backend step for one user-owned job (also supports re-supplying a fresh token)
  app.post(
    '/api/meta/photos/jobs/:jobId/tick',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.status(503).json({ error: 'Cloudflare R2 is not configured.' });
        return;
      }

      const uid = req.uid as string;
      const jobId = isValidPhotoJobId(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }

      const s3 = getR2Client(config);
      const key = photoJobR2Key(uid, jobId);

      // Optional token refresh when resuming a needs_token job
      if (req.body?.sealedToken || req.body?.fbUserId) {
        const existing = await readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, key);
        if (!existing || existing.ownerUid !== uid) {
          res.status(404).json({ error: 'Queue job not found.' });
          return;
        }
        const fbUserId = isValidMetaId(req.body?.fbUserId) || existing.fbUserId;
        let userToken = accountTokenVault.get(`${uid}:${fbUserId}`)?.accessToken ?? null;
        if (!userToken && req.body?.sealedToken) {
          userToken = unsealMetaToken(uid, fbUserId, req.body?.sealedToken);
          if (userToken) cacheAccountToken(uid, fbUserId, userToken);
        }
        if (userToken) {
          let refreshedPageToken: string | null = null;
          const directPageRes = await fetchGraphJson<{ access_token?: string }>(
            `/${encodeURIComponent(existing.pageId)}?fields=access_token`,
            userToken
          );
          if (directPageRes.ok && directPageRes.data.access_token) {
            refreshedPageToken = directPageRes.data.access_token;
          } else {
            const mePageRes = await fetchGraphJson<{ id?: string }>('/me?fields=id', userToken);
            if (mePageRes.ok && String(mePageRes.data.id ?? '') === existing.pageId) {
              refreshedPageToken = userToken;
            }
          }
          if (refreshedPageToken) {
            existing.sealedPageToken = sealWithAad(
              `photo-job:${uid}:${existing.jobId}`,
              refreshedPageToken
            );
            existing.status = 'queued';
            existing.nextAttemptAt = 0;
            existing.processingUntil = 0;
            existing.rateLimitMessage = undefined;
            existing.updatedAt = Date.now();
            await writeR2Json(s3, config.bucketName, key, existing);
          }
        }
      }

      const force = req.body?.force === true;
      const result = await processPhotoJobByKey(s3, config, key, IS_SERVERLESS ? 2 : 4, { force });
      if (!result.job) {
        res.status(404).json({ error: 'Queue job not found.' });
        return;
      }

      res.json({
        ok: true,
        processed: result.processed,
        rateLimited: result.rateLimited,
        job: toPublicPhotoJob(result.job),
      });
    }
  );

  // Cancel & delete a user-owned photo job (cleans up any remaining unscheduled R2 images)
  app.delete(
    '/api/meta/photos/jobs/:jobId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.status(503).json({ error: 'Cloudflare R2 is not configured.' });
        return;
      }

      const uid = req.uid as string;
      const jobId = isValidPhotoJobId(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }

      const s3 = getR2Client(config);
      const key = photoJobR2Key(uid, jobId);
      const job = await readR2Json<PhotoQueueJobRecord>(s3, config.bucketName, key);
      if (!job || job.ownerUid !== uid) {
        res.status(404).json({ error: 'Queue job not found.' });
        return;
      }

      for (const item of job.items) {
        if (item.status === 'pending' && isSafeR2ObjectKey(uid, item.objectKey, 'images')) {
          await deleteR2ObjectSafe(s3, config.bucketName, item.objectKey);
        }
      }
      await deleteR2ObjectSafe(s3, config.bucketName, key);

      res.json({ ok: true });
    }
  );

  // =========================================================================
  // Server-backed Slow Reel Schedule Queue (persisted in Cloudflare R2)
  // User uploads videos -> clicks Schedule -> server copies videos to
  // reel-queue-media/ (safe from 1-day reels/ lifecycle rules!) -> drains
  // 1 Reel at a time with gentle 3-15 min spacing & multi-day exponential
  // backoff on Meta rate limits -> deletes each video from R2 once every
  // target Page referencing it completes.
  // =========================================================================

  type ReelQueueItemStatus = 'pending' | 'scheduled' | 'error';
  type ReelQueueJobStatus =
    | 'queued'
    | 'processing'
    | 'rate_limited'
    | 'needs_token'
    | 'completed'
    | 'completed_with_errors';

  interface ReelQueueItemRecord {
    id: string;
    fileName: string;
    objectKey: string; // Stored under reel-queue-media/${uid}/...; cleared after R2 cleanup
    pageId: string;
    pageDocId: string;
    pageName: string;
    accountId: string;
    fbUserId: string;
    caption: string;
    scheduledPublishTime: number;
    adjustedFrom?: number;
    status: ReelQueueItemStatus;
    attempts: number;
    videoId?: string | null;
    permalinkUrl?: string | null;
    error?: string;
    lastAttemptAt?: number;
    completedAt?: number;
  }

  interface ReelQueueJobRecord {
    jobId: string;
    ownerUid: string;
    sealedPageTokens: Record<string, string>; // Keyed by pageId; AES-256-GCM sealed with AAD; wiped on finish
    status: ReelQueueJobStatus;
    createdAt: number;
    updatedAt: number;
    completedAt?: number;
    nextAttemptAt: number;
    processingUntil: number;
    rateLimitMessage?: string;
    lastPageId?: string;
    items: ReelQueueItemRecord[];
  }

  const activeReelJobKeys = new Set<string>();

  function reelJobR2Key(uid: string, jobId: string): string {
    return `${REEL_JOB_PREFIX}${uid}/${jobId}.json`;
  }

  function randomBetweenMs(minMs: number, maxMs: number): number {
    const span = Math.max(0, maxMs - minMs);
    if (span === 0) return minMs;
    const rand = crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
    return Math.round(minMs + rand * span);
  }

  function getReelRetryWaitMs(attempt: number): number {
    const idx = Math.max(0, Math.min(REEL_BACKOFF_MINUTES.length - 1, attempt - 1));
    const baseMs = REEL_BACKOFF_MINUTES[idx] * 60 * 1000;
    // Small positive jitter (±10%) to avoid thundering herds
    const jitter = Math.round(baseMs * 0.1 * ((crypto.randomBytes(2).readUInt16BE(0) / 0xffff) * 2 - 1));
    return Math.max(5 * 60 * 1000, baseMs + jitter);
  }

  function isMetaRateLimitMessage(message?: string): boolean {
    if (!message) return false;
    return /rate\s*limit|too\s*many|limit\s*reached|try\s*again\s*later|temporarily\s*blocked|reduce\s*the\s*amount\s*of\s*data|video\s*upload\s*limit|request\s*limit|throttl|over\s*capacity/i.test(
      message
    );
  }

  function isReelRetryableFailure(
    status: number,
    code?: number,
    message?: string,
    retriableHint?: boolean
  ): boolean {
    if (retriableHint) return true;
    if (isMetaRateLimitOrTransient(status, code)) return true;
    if (isMetaRateLimitMessage(message)) return true;
    return false;
  }

  function interleaveReelItemsByPage(items: ReelQueueItemRecord[]): ReelQueueItemRecord[] {
    if (items.length <= 2) return items;
    const remaining = [...items];
    const result: ReelQueueItemRecord[] = [];
    let lastPage = '';
    while (remaining.length > 0) {
      let pickIdx = remaining.findIndex((it) => it.pageId !== lastPage);
      if (pickIdx < 0) pickIdx = 0;
      const [chosen] = remaining.splice(pickIdx, 1);
      result.push(chosen);
      lastPage = chosen.pageId;
    }
    return result;
  }

  function toPublicReelJob(job: ReelQueueJobRecord) {
    const scheduledCount = job.items.filter((i) => i.status === 'scheduled').length;
    const pendingCount = job.items.filter((i) => i.status === 'pending').length;
    const errorCount = job.items.filter((i) => i.status === 'error').length;
    const uniqueMediaPending = new Set(
      job.items
        .filter((i) => i.status === 'pending' && i.objectKey)
        .map((i) => i.objectKey)
    ).size;
    const uniquePages = Array.from(new Set(job.items.map((i) => i.pageName))).filter(Boolean);
    return {
      jobId: job.jobId,
      pageNames: uniquePages,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt ?? null,
      nextAttemptAt: job.nextAttemptAt,
      processingUntil: job.processingUntil ?? 0,
      rateLimitMessage: job.rateLimitMessage ?? null,
      totalCount: job.items.length,
      scheduledCount,
      pendingCount,
      errorCount,
      storedVideoCount: uniqueMediaPending,
      items: job.items.map((i) => ({
        id: i.id,
        fileName: i.fileName,
        pageId: i.pageId,
        pageDocId: i.pageDocId,
        pageName: i.pageName,
        accountId: i.accountId,
        fbUserId: i.fbUserId,
        caption: i.caption,
        scheduledPublishTime: i.scheduledPublishTime,
        adjustedFrom: i.adjustedFrom ?? null,
        status: i.status,
        attempts: i.attempts,
        videoId: i.videoId ?? null,
        permalinkUrl: i.permalinkUrl ?? null,
        error: i.error ?? null,
        lastAttemptAt: i.lastAttemptAt ?? null,
        completedAt: i.completedAt ?? null,
      })),
    };
  }

  async function cleanupReelMediaIfUnreferenced(
    s3: S3Client,
    bucketName: string,
    uid: string,
    job: ReelQueueJobRecord,
    targetKey: string
  ): Promise<void> {
    if (!targetKey) return;
    const stillUsed = job.items.some(
      (it) => it.status === 'pending' && it.objectKey === targetKey
    );
    if (stillUsed) return;
    if (isSafeR2ObjectKey(uid, targetKey, 'reel-queue-media')) {
      await deleteR2ObjectSafe(s3, bucketName, targetKey);
    }
    for (const it of job.items) {
      if (it.status !== 'pending' && it.objectKey === targetKey) {
        it.objectKey = '';
      }
    }
  }

  function finalizeReelJobIfDone(job: ReelQueueJobRecord, now: number): boolean {
    if (job.items.some((i) => i.status === 'pending')) return false;
    const hasErrors = job.items.some((i) => i.status === 'error');
    job.status = hasErrors ? 'completed_with_errors' : 'completed';
    job.completedAt = now;
    job.updatedAt = now;
    job.processingUntil = 0;
    job.nextAttemptAt = 0;
    job.sealedPageTokens = {};
    job.rateLimitMessage = undefined;
    return true;
  }

  async function processReelJobByKey(
    s3: S3Client,
    config: R2Config,
    jobKey: string,
    options?: { force?: boolean }
  ): Promise<{
    job: ReelQueueJobRecord | null;
    processed: number;
    rateLimited: boolean;
  }> {
    if (activeReelJobKeys.has(jobKey)) {
      const current = await readR2Json<ReelQueueJobRecord>(s3, config.bucketName, jobKey);
      return { job: current, processed: 0, rateLimited: false };
    }

    activeReelJobKeys.add(jobKey);
    try {
      const job = await readR2Json<ReelQueueJobRecord>(s3, config.bucketName, jobKey);
      if (!job || !job.jobId || !job.ownerUid || !Array.isArray(job.items)) {
        return { job: null, processed: 0, rateLimited: false };
      }

      const now = Date.now();

      // Auto-purge finished manifests older than 14 days
      if (
        (job.status === 'completed' || job.status === 'completed_with_errors') &&
        job.completedAt &&
        now - job.completedAt > REEL_JOB_TTL_MS
      ) {
        await deleteR2ObjectSafe(s3, config.bucketName, jobKey);
        return { job: null, processed: 0, rateLimited: false };
      }

      if (
        job.status === 'completed' ||
        job.status === 'completed_with_errors' ||
        job.status === 'needs_token'
      ) {
        return { job, processed: 0, rateLimited: false };
      }
      if (!options?.force && job.nextAttemptAt > now) {
        return { job, processed: 0, rateLimited: job.status === 'rate_limited' };
      }
      if (!options?.force && job.processingUntil > now) {
        return { job, processed: 0, rateLimited: false };
      }

      const pendingIdx = job.items.findIndex((it) => it.status === 'pending');
      if (pendingIdx < 0) {
        finalizeReelJobIfDone(job, now);
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 0, rateLimited: false };
      }

      const item = job.items[pendingIdx];

      // Unseal the Page Access Token for this item's Page
      const sealedToken = job.sealedPageTokens?.[item.pageId];
      const pageAccessToken = unsealWithAad(
        `reel-job:${job.ownerUid}:${job.jobId}:${item.pageId}`,
        sealedToken,
        4096
      );
      if (!pageAccessToken) {
        job.status = 'needs_token';
        job.rateLimitMessage = `Saved token for ${item.pageName} could not be decrypted (key rotated or expired). Click Resume to continue remaining Reels.`;
        job.processingUntil = 0;
        job.updatedAt = now;
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 0, rateLimited: false };
      }

      // Claim lease before contacting Meta (at most 1 Reel per run)
      job.status = 'processing';
      job.processingUntil = now + REEL_JOB_LEASE_MS;
      job.rateLimitMessage = undefined;
      job.updatedAt = now;
      await writeR2Json(s3, config.bucketName, jobKey, job);

      const nowSec = Math.floor(Date.now() / 1000);
      const minMetaSec = nowSec + 10 * 60;
      const maxMetaSec = nowSec + 29 * 24 * 60 * 60;

      // Multi-day safety: if a Reel waited in storage past its slot or under 10m, push to +1 hour
      let targetSec = item.scheduledPublishTime;
      if (targetSec < minMetaSec) {
        if (!item.adjustedFrom) item.adjustedFrom = targetSec;
        targetSec = nowSec + 60 * 60;
        item.scheduledPublishTime = targetSec;
      }

      if (targetSec > maxMetaSec) {
        const oldKey = item.objectKey;
        item.status = 'error';
        item.error = 'Scheduled time exceeds Facebook’s 29-day API scheduling limit.';
        item.completedAt = Date.now();
        item.lastAttemptAt = Date.now();
        await cleanupReelMediaIfUnreferenced(s3, config.bucketName, job.ownerUid, job, oldKey);
        if (!finalizeReelJobIfDone(job, Date.now())) {
          job.status = 'queued';
          job.processingUntil = 0;
          job.nextAttemptAt = Date.now() + 10_000;
          job.updatedAt = Date.now();
        }
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 1, rateLimited: false };
      }

      if (!isSafeR2ObjectKey(job.ownerUid, item.objectKey, 'reel-queue-media')) {
        item.status = 'error';
        item.error = 'Queued video reference is no longer valid in storage.';
        item.objectKey = '';
        item.completedAt = Date.now();
        item.lastAttemptAt = Date.now();
        if (!finalizeReelJobIfDone(job, Date.now())) {
          job.status = 'queued';
          job.processingUntil = 0;
          job.nextAttemptAt = Date.now() + 10_000;
          job.updatedAt = Date.now();
        }
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 1, rateLimited: false };
      }

      let fileUrl: string;
      if (config.publicBaseUrl) {
        fileUrl = `${config.publicBaseUrl}/${encodeObjectKeyPath(item.objectKey)}`;
      } else {
        try {
          fileUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({
              Bucket: config.bucketName,
              Key: item.objectKey,
            }),
            { expiresIn: R2_PRESIGN_GET_EXPIRES_SEC }
          );
        } catch {
          item.attempts += 1;
          item.lastAttemptAt = Date.now();
          const waitMs = getReelRetryWaitMs(item.attempts);
          job.status = 'rate_limited';
          job.nextAttemptAt = Date.now() + waitMs;
          job.rateLimitMessage = 'Temporary storage error while reading queued video. Retrying automatically.';
          job.processingUntil = 0;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          return { job, processed: 1, rateLimited: true };
        }
      }

      item.attempts += 1;
      item.lastAttemptAt = Date.now();

      const handleRetryOrFail = async (
        errorMsg: string,
        code: number | undefined,
        httpStatus: number,
        retriableHint = false
      ): Promise<{ job: ReelQueueJobRecord; processed: number; rateLimited: boolean }> => {
        if (isMetaTokenIssueCode(code)) {
          job.status = 'needs_token';
          job.rateLimitMessage = `${item.pageName}: ${errorMsg}`;
          job.processingUntil = 0;
          job.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, job);
          return { job, processed: 1, rateLimited: false };
        }

        const retryable = isReelRetryableFailure(httpStatus, code, errorMsg, retriableHint);
        if (retryable && item.attempts < REEL_JOB_MAX_ATTEMPTS) {
          const waitMs = getReelRetryWaitMs(item.attempts);
          job.status = 'rate_limited';
          job.nextAttemptAt = Date.now() + waitMs;
          job.rateLimitMessage = `Slow retry paused for ${item.fileName} (${errorMsg}). Video stays safely stored in R2.`;
          job.processingUntil = 0;
          job.updatedAt = Date.now();
          item.error = `Waiting to retry (${item.attempts}/${REEL_JOB_MAX_ATTEMPTS}): ${errorMsg}`.slice(0, 260);
          await writeR2Json(s3, config.bucketName, jobKey, job);
          return { job, processed: 1, rateLimited: true };
        }

        // Permanent error or exhausted 24 multi-day retries
        const oldKey = item.objectKey;
        item.status = 'error';
        item.error = errorMsg.slice(0, 260);
        item.completedAt = Date.now();
        await cleanupReelMediaIfUnreferenced(s3, config.bucketName, job.ownerUid, job, oldKey);
        if (!finalizeReelJobIfDone(job, Date.now())) {
          job.status = 'queued';
          job.processingUntil = 0;
          job.nextAttemptAt = Date.now() + randomBetweenMs(60_000, 120_000);
          job.updatedAt = Date.now();
        }
        await writeR2Json(s3, config.bucketName, jobKey, job);
        return { job, processed: 1, rateLimited: false };
      };

      // Step 1: Initialize Reel upload session
      const startRes = await postGraphForm<{
        video_id?: string;
        upload_url?: string;
      }>(`/${encodeURIComponent(item.pageId)}/video_reels`, pageAccessToken, {
        upload_phase: 'start',
      });

      if (!startRes.ok || !startRes.data.video_id || !startRes.data.upload_url) {
        const msg = startRes.ok
          ? 'Facebook did not return a Reel upload session. Check pages_manage_posts permission.'
          : startRes.message;
        return handleRetryOrFail(
          msg,
          startRes.ok ? undefined : startRes.code,
          startRes.ok ? 400 : startRes.status
        );
      }

      const safeUploadUrl = isAllowedRuploadUrl(startRes.data.upload_url);
      if (!safeUploadUrl) {
        return handleRetryOrFail(
          'Received an unexpected upload destination from Facebook.',
          undefined,
          502,
          true
        );
      }

      const videoId = String(startRes.data.video_id).slice(0, 120);

      // Step 2: Tell Meta to pull the video directly from Cloudflare R2 via file_url
      try {
        const ingestRes = await fetch(safeUploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `OAuth ${pageAccessToken}`,
            file_url: fileUrl,
          },
          signal: AbortSignal.timeout(REEL_UPLOAD_TIMEOUT_MS),
        });

        let ingestPayload: unknown = null;
        try {
          ingestPayload = await ingestRes.json();
        } catch {
          ingestPayload = null;
        }

        if (!ingestRes.ok) {
          const errPayload = ingestPayload as (GraphErrorPayload & {
            debug_info?: { message?: string; retriable?: boolean };
          }) | null;
          const debugMsg =
            typeof errPayload?.debug_info?.message === 'string'
              ? errPayload.debug_info.message.slice(0, 220)
              : null;
          const msg = debugMsg || formatMetaErrorMessage(errPayload, ingestRes.status);
          return handleRetryOrFail(
            msg,
            errPayload?.error?.code,
            ingestRes.status,
            Boolean(errPayload?.debug_info?.retriable)
          );
        }
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === 'TimeoutError';
        const msg = isTimeout
          ? 'Timed out while Facebook pulled the video from Cloudflare R2.'
          : 'Network error while sending the video URL to Facebook.';
        return handleRetryOrFail(msg, undefined, 504, true);
      }

      // Step 3: Finish & schedule Reel on Facebook
      const finishRes = await postGraphForm<{
        success?: boolean;
        post_id?: string;
        message?: string;
      }>(`/${encodeURIComponent(item.pageId)}/video_reels`, pageAccessToken, {
        upload_phase: 'finish',
        video_id: videoId,
        video_state: 'SCHEDULED',
        scheduled_publish_time: String(targetSec),
        ...(item.caption ? { description: item.caption } : {}),
      });

      if (!finishRes.ok) {
        return handleRetryOrFail(
          finishRes.message,
          finishRes.code,
          finishRes.status
        );
      }

      let permalinkUrl: string | undefined;
      try {
        const infoRes = await fetchGraphJson<{ permalink_url?: string }>(
          `/${encodeURIComponent(videoId)}?fields=permalink_url`,
          pageAccessToken
        );
        if (infoRes.ok) {
          permalinkUrl = extractSafePermalink(infoRes.data.permalink_url);
        }
      } catch {
        permalinkUrl = undefined;
      }

      const oldKey = item.objectKey;
      item.status = 'scheduled';
      item.videoId = videoId;
      item.permalinkUrl = permalinkUrl ?? null;
      item.error = undefined;
      item.completedAt = Date.now();
      job.lastPageId = item.pageId;

      // Only delete video from R2 once zero other pending items reference it
      await cleanupReelMediaIfUnreferenced(s3, config.bucketName, job.ownerUid, job, oldKey);

      if (!finalizeReelJobIfDone(job, Date.now())) {
        const nextPending = job.items.find((it) => it.status === 'pending');
        const samePageNext = nextPending && nextPending.pageId === item.pageId;
        const cooldownMs = samePageNext
          ? randomBetweenMs(REEL_COOLDOWN_SAME_PAGE_MIN_MS, REEL_COOLDOWN_SAME_PAGE_MAX_MS)
          : randomBetweenMs(REEL_COOLDOWN_DIFF_PAGE_MIN_MS, REEL_COOLDOWN_DIFF_PAGE_MAX_MS);
        job.status = 'queued';
        job.processingUntil = 0;
        job.nextAttemptAt = Date.now() + cooldownMs;
        job.updatedAt = Date.now();
        job.rateLimitMessage = undefined;
      }

      await writeR2Json(s3, config.bucketName, jobKey, job);
      return { job, processed: 1, rateLimited: false };
    } catch (err) {
      // Never leave a Reel job orphaned in 'processing' if an unexpected error occurs
      try {
        const current = await readR2Json<ReelQueueJobRecord>(s3, config.bucketName, jobKey);
        if (current && current.status === 'processing') {
          current.status = 'rate_limited';
          current.processingUntil = 0;
          current.nextAttemptAt = Date.now() + 2 * 60_000;
          current.rateLimitMessage =
            err instanceof Error && err.message
              ? `Temporary error (${err.message.slice(0, 140)}). Retrying shortly.`
              : 'Temporary error while scheduling Reel. Retrying shortly.';
          current.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, jobKey, current);
          return { job: current, processed: 0, rateLimited: true };
        }
      } catch {
        // Ignore secondary R2 recovery error
      }
      throw err;
    } finally {
      activeReelJobKeys.delete(jobKey);
    }
  }

  // Enqueue uploaded Reels into persistent R2 storage for slow, reliable scheduling
  app.post(
    '/api/meta/reels/enqueue',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config, missing } = getR2Status();
      if (!config) {
        res.status(503).json({
          r2NotConfigured: true,
          missing,
          error: `Cloudflare R2 is not configured yet. Missing: ${missing.join(', ')}.`,
        });
        return;
      }

      const uid = req.uid as string;
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (rawItems.length === 0 || rawItems.length > MAX_REEL_JOB_ITEMS) {
        res.status(400).json({
          error: `Batch must contain between 1 and ${MAX_REEL_JOB_ITEMS} scheduled Reel targets.`,
        });
        return;
      }

      const accountsInput = Array.isArray(req.body?.accounts) ? req.body.accounts : [];
      const sealedByFbUserId = new Map<string, string>();
      for (const acc of accountsInput.slice(0, 100)) {
        if (!acc || typeof acc !== 'object') continue;
        const fbUserId = isValidMetaId((acc as { fbUserId?: unknown }).fbUserId);
        const sealedToken = (acc as { sealedToken?: unknown }).sealedToken;
        if (fbUserId && typeof sealedToken === 'string' && sealedToken.startsWith('v1:')) {
          sealedByFbUserId.set(fbUserId, sealedToken);
        }
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const minSec = nowSec + 10 * 60;
      const oneHourFromNowSec = nowSec + 60 * 60;
      const maxSec = nowSec + 29 * 24 * 60 * 60;

      interface DraftReelItem {
        sourceKey: string;
        fileName: string;
        pageId: string;
        pageDocId: string;
        pageName: string;
        accountId: string;
        fbUserId: string;
        caption: string;
        scheduledPublishTime: number;
        adjustedFrom?: number;
      }

      const draftItems: DraftReelItem[] = [];
      let autoMovedOffset = 0;

      for (let i = 0; i < rawItems.length; i++) {
        const entry = rawItems[i] as Record<string, unknown>;
        const sourceKey = isSafeR2ObjectKey(uid, entry?.objectKey, 'reels');
        if (!sourceKey) {
          res.status(400).json({ error: `Reel #${i + 1} has an invalid uploaded video reference.` });
          return;
        }
        const pageId = isValidMetaPageId(entry?.pageId);
        if (!pageId) {
          res.status(400).json({ error: `Reel #${i + 1} is missing a valid Facebook Page ID.` });
          return;
        }
        const fbUserId = isValidMetaId(entry?.fbUserId);
        if (!fbUserId) {
          res.status(400).json({ error: `Reel #${i + 1} is missing a linked Facebook account.` });
          return;
        }
        const rawScheduled = Number(entry?.scheduledPublishTime);
        if (!Number.isInteger(rawScheduled) || rawScheduled <= 0) {
          res.status(400).json({ error: `Reel #${i + 1} has an invalid scheduled timestamp.` });
          return;
        }

        let scheduledPublishTime = rawScheduled;
        let adjustedFrom: number | undefined;
        if (scheduledPublishTime < minSec) {
          adjustedFrom = scheduledPublishTime;
          scheduledPublishTime = oneHourFromNowSec + autoMovedOffset * 60;
          autoMovedOffset += 5;
        }
        if (scheduledPublishTime > maxSec) {
          res.status(400).json({
            error: `Reel #${i + 1} scheduled time exceeds Facebook’s 29-day API scheduling limit.`,
          });
          return;
        }

        const fileName =
          typeof entry?.fileName === 'string' && entry.fileName.trim()
            ? entry.fileName.trim().slice(0, 120)
            : `reel-${i + 1}.mp4`;
        const caption =
          typeof entry?.caption === 'string' ? entry.caption.trim().slice(0, 2200) : '';
        const pageDocId =
          typeof entry?.pageDocId === 'string' && entry.pageDocId.trim()
            ? entry.pageDocId.trim().slice(0, 120)
            : pageId;
        const pageName =
          typeof entry?.pageName === 'string' && entry.pageName.trim()
            ? entry.pageName.trim().slice(0, 120)
            : 'Facebook Page';
        const accountId =
          typeof entry?.accountId === 'string' && entry.accountId.trim()
            ? entry.accountId.trim().slice(0, 120)
            : '';

        draftItems.push({
          sourceKey,
          fileName,
          pageId,
          pageDocId,
          pageName,
          accountId,
          fbUserId,
          caption,
          scheduledPublishTime,
          ...(adjustedFrom !== undefined ? { adjustedFrom } : {}),
        });
      }

      // Resolve & seal Page Access Token for each unique Page up front
      sweepExpiredAccountTokens();
      const jobId = `rjob_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const sealedPageTokens: Record<string, string> = {};
      const resolvedPageNames = new Map<string, string>();
      const uniquePageTargets = new Map<string, { fbUserId: string; pageName: string }>();
      for (const it of draftItems) {
        if (!uniquePageTargets.has(it.pageId)) {
          uniquePageTargets.set(it.pageId, { fbUserId: it.fbUserId, pageName: it.pageName });
        }
      }

      for (const [pageId, meta] of uniquePageTargets.entries()) {
        let userToken = accountTokenVault.get(`${uid}:${meta.fbUserId}`)?.accessToken ?? null;
        if (!userToken) {
          const sealed = sealedByFbUserId.get(meta.fbUserId);
          if (sealed) {
            userToken = unsealMetaToken(uid, meta.fbUserId, sealed);
            if (userToken) cacheAccountToken(uid, meta.fbUserId, userToken);
          }
        }
        if (!userToken) {
          res.status(401).json({
            tokenIssue: true,
            error: `No active stored token found for ${meta.pageName}. Reconnect in Accounts and try again.`,
          });
          return;
        }

        const directPageRes = await fetchGraphJson<{
          id?: string;
          name?: string;
          access_token?: string;
        }>(`/${encodeURIComponent(pageId)}?fields=id,name,access_token`, userToken);

        if (directPageRes.ok && directPageRes.data.access_token) {
          sealedPageTokens[pageId] = sealWithAad(
            `reel-job:${uid}:${jobId}:${pageId}`,
            directPageRes.data.access_token
          );
          if (directPageRes.data.name) {
            resolvedPageNames.set(pageId, String(directPageRes.data.name).slice(0, 120));
          }
        } else {
          const mePageRes = await fetchGraphJson<{ id?: string; name?: string }>(
            '/me?fields=id,name',
            userToken
          );
          if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
            sealedPageTokens[pageId] = sealWithAad(
              `reel-job:${uid}:${jobId}:${pageId}`,
              userToken
            );
            if (mePageRes.data.name) {
              resolvedPageNames.set(pageId, String(mePageRes.data.name).slice(0, 120));
            }
          } else {
            const isTokenErr = !directPageRes.ok && isMetaTokenIssueCode(directPageRes.code);
            if (isTokenErr) accountTokenVault.delete(`${uid}:${meta.fbUserId}`);
            res.status(isTokenErr ? 401 : 400).json({
              tokenIssue: isTokenErr || directPageRes.ok,
              error: directPageRes.ok
                ? `Could not retrieve a Page token for ${meta.pageName}. Ensure pages_manage_posts permission is granted.`
                : directPageRes.message,
            });
            return;
          }
        }
      }

      // Server-side copy unique videos from reels/ -> reel-queue-media/ so 1-day reels/ lifecycle rules never delete queued Reels
      const s3 = getR2Client(config);
      const copiedKeyMap = new Map<string, string>();
      const uniqueSourceKeys = Array.from(new Set(draftItems.map((d) => d.sourceKey)));

      for (const sourceKey of uniqueSourceKeys) {
        const extMatch = sourceKey.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
        const ext = extMatch && ['mp4', 'mov', 'm4v', 'webm'].includes(extMatch[1]) ? extMatch[1] : 'mp4';
        const destKey = `${REEL_QUEUE_MEDIA_PREFIX}${uid}/${jobId}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
        try {
          await s3.send(
            new CopyObjectCommand({
              Bucket: config.bucketName,
              CopySource: `${config.bucketName}/${encodeObjectKeyPath(sourceKey)}`,
              Key: destKey,
            })
          );
          copiedKeyMap.set(sourceKey, destKey);
        } catch {
          // Clean up any copies made before failing
          for (const created of copiedKeyMap.values()) {
            await deleteR2ObjectSafe(s3, config.bucketName, created);
          }
          res.status(500).json({
            error: 'Could not move uploaded video into persistent queue storage. Please retry.',
          });
          return;
        }
      }

      const rawQueueItems: ReelQueueItemRecord[] = draftItems.map((d, idx) => ({
        id: `ritem_${idx + 1}_${crypto.randomBytes(4).toString('hex')}`,
        fileName: d.fileName,
        objectKey: copiedKeyMap.get(d.sourceKey) as string,
        pageId: d.pageId,
        pageDocId: d.pageDocId,
        pageName: resolvedPageNames.get(d.pageId) ?? d.pageName,
        accountId: d.accountId,
        fbUserId: d.fbUserId,
        caption: d.caption,
        scheduledPublishTime: d.scheduledPublishTime,
        ...(d.adjustedFrom !== undefined ? { adjustedFrom: d.adjustedFrom } : {}),
        status: 'pending',
        attempts: 0,
      }));

      const items = interleaveReelItemsByPage(rawQueueItems);
      const now = Date.now();
      const job: ReelQueueJobRecord = {
        jobId,
        ownerUid: uid,
        sealedPageTokens,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        nextAttemptAt: 0,
        processingUntil: 0,
        items,
      };

      const jobKey = reelJobR2Key(uid, jobId);
      try {
        await writeR2Json(s3, config.bucketName, jobKey, job);
      } catch {
        for (const created of copiedKeyMap.values()) {
          await deleteR2ObjectSafe(s3, config.bucketName, created);
        }
        res.status(500).json({ error: 'Could not save Reel schedule queue to Cloudflare R2.' });
        return;
      }

      // Remove original temporary reels/ copies now that persistent reel-queue-media/ copies are safely saved
      for (const sourceKey of uniqueSourceKeys) {
        await deleteR2ObjectSafe(s3, config.bucketName, sourceKey);
      }

      // On long-lived Node servers we can kick off immediately; on Vercel serverless the client triggers an awaited /tick right after 202 so Vercel doesn't freeze the lambda mid-upload
      if (!IS_SERVERLESS) {
        void processReelJobByKey(s3, config, jobKey).catch(() => {
          // Recorded safely in job manifest
        });
      }

      res.status(202).json({
        ok: true,
        persistentKeyConfigured: HAS_PERSISTENT_ENCRYPTION_KEY,
        cronConfigured: Boolean(process.env.CRON_SECRET?.trim()),
        job: toPublicReelJob(job),
      });
    }
  );

  // List caller's own persistent Reel queue jobs (strictly scoped by UID)
  app.get(
    '/api/meta/reels/jobs',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.json({ jobs: [], r2NotConfigured: true });
        return;
      }

      const uid = req.uid as string;
      const s3 = getR2Client(config);
      const prefix = `${REEL_JOB_PREFIX}${uid}/`;
      try {
        const listed = await s3.send(
          new ListObjectsV2Command({
            Bucket: config.bucketName,
            Prefix: prefix,
            MaxKeys: 50,
          })
        );
        const keys = (listed.Contents || [])
          .map((obj) => obj.Key)
          .filter((k): k is string => Boolean(k && k.endsWith('.json')));

        const now = Date.now();
        const jobs: ReturnType<typeof toPublicReelJob>[] = [];
        for (let i = 0; i < keys.length; i += 6) {
          const chunk = keys.slice(i, i + 6);
          const loaded = await Promise.all(
            chunk.map((key) =>
              readR2Json<ReelQueueJobRecord>(s3, config.bucketName, key).then((job) => ({
                key,
                job,
              }))
            )
          );
          for (const { key, job } of loaded) {
            if (!job || job.ownerUid !== uid) continue;
            if (
              (job.status === 'completed' || job.status === 'completed_with_errors') &&
              job.completedAt &&
              now - job.completedAt > REEL_JOB_TTL_MS
            ) {
              await deleteR2ObjectSafe(s3, config.bucketName, key);
              continue;
            }
            jobs.push(toPublicReelJob(job));
          }
        }

        jobs.sort((a, b) => b.createdAt - a.createdAt);
        res.json({
          jobs,
          cronConfigured: Boolean(process.env.CRON_SECRET?.trim()),
          persistentKeyConfigured: HAS_PERSISTENT_ENCRYPTION_KEY,
        });
      } catch {
        res.status(500).json({ error: 'Could not load background Reel queue jobs.' });
      }
    }
  );

  // Trigger 1 gentle step for a user-owned Reel queue job (supports refreshing tokens on Resume)
  app.post(
    '/api/meta/reels/jobs/:jobId/tick',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.status(503).json({ error: 'Cloudflare R2 is not configured.' });
        return;
      }

      const uid = req.uid as string;
      const jobId = isValidPhotoJobId(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }

      const s3 = getR2Client(config);
      const key = reelJobR2Key(uid, jobId);

      // Optional token refresh when resuming a needs_token job
      if (Array.isArray(req.body?.accounts) && req.body.accounts.length > 0) {
        const existing = await readR2Json<ReelQueueJobRecord>(s3, config.bucketName, key);
        if (!existing || existing.ownerUid !== uid) {
          res.status(404).json({ error: 'Queue job not found.' });
          return;
        }
        const sealedByFbUserId = new Map<string, string>();
        for (const acc of req.body.accounts.slice(0, 100)) {
          if (!acc || typeof acc !== 'object') continue;
          const fbUserId = isValidMetaId((acc as { fbUserId?: unknown }).fbUserId);
          const sealedToken = (acc as { sealedToken?: unknown }).sealedToken;
          if (fbUserId && typeof sealedToken === 'string' && sealedToken.startsWith('v1:')) {
            sealedByFbUserId.set(fbUserId, sealedToken);
          }
        }
        const pendingPages = new Map<string, string>();
        for (const it of existing.items) {
          if (it.status === 'pending' && !pendingPages.has(it.pageId)) {
            pendingPages.set(it.pageId, it.fbUserId);
          }
        }
        let refreshedAny = false;
        for (const [pageId, fbUserId] of pendingPages.entries()) {
          let userToken = accountTokenVault.get(`${uid}:${fbUserId}`)?.accessToken ?? null;
          if (!userToken) {
            const sealed = sealedByFbUserId.get(fbUserId);
            if (sealed) {
              userToken = unsealMetaToken(uid, fbUserId, sealed);
              if (userToken) cacheAccountToken(uid, fbUserId, userToken);
            }
          }
          if (!userToken) continue;
          let refreshedPageToken: string | null = null;
          const directPageRes = await fetchGraphJson<{ access_token?: string }>(
            `/${encodeURIComponent(pageId)}?fields=access_token`,
            userToken
          );
          if (directPageRes.ok && directPageRes.data.access_token) {
            refreshedPageToken = directPageRes.data.access_token;
          } else {
            const mePageRes = await fetchGraphJson<{ id?: string }>('/me?fields=id', userToken);
            if (mePageRes.ok && String(mePageRes.data.id ?? '') === pageId) {
              refreshedPageToken = userToken;
            }
          }
          if (refreshedPageToken) {
            existing.sealedPageTokens = existing.sealedPageTokens || {};
            existing.sealedPageTokens[pageId] = sealWithAad(
              `reel-job:${uid}:${existing.jobId}:${pageId}`,
              refreshedPageToken
            );
            refreshedAny = true;
          }
        }
        if (refreshedAny) {
          existing.status = 'queued';
          existing.nextAttemptAt = 0;
          existing.processingUntil = 0;
          existing.rateLimitMessage = undefined;
          existing.updatedAt = Date.now();
          await writeR2Json(s3, config.bucketName, key, existing);
        }
      }

      const force = req.body?.force === true;
      const result = await processReelJobByKey(s3, config, key, { force });
      if (!result.job) {
        res.status(404).json({ error: 'Queue job not found.' });
        return;
      }

      res.json({
        ok: true,
        processed: result.processed,
        rateLimited: result.rateLimited,
        job: toPublicReelJob(result.job),
      });
    }
  );

  // Cancel & delete a user-owned Reel queue job (immediately cleans up all pending videos in R2)
  app.delete(
    '/api/meta/reels/jobs/:jobId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { config } = getR2Status();
      if (!config) {
        res.status(503).json({ error: 'Cloudflare R2 is not configured.' });
        return;
      }

      const uid = req.uid as string;
      const jobId = isValidPhotoJobId(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }

      const s3 = getR2Client(config);
      const key = reelJobR2Key(uid, jobId);
      const job = await readR2Json<ReelQueueJobRecord>(s3, config.bucketName, key);
      if (!job || job.ownerUid !== uid) {
        res.status(404).json({ error: 'Queue job not found.' });
        return;
      }

      const uniqueMediaKeys = new Set(
        job.items
          .map((it) => it.objectKey)
          .filter((k) => Boolean(k && isSafeR2ObjectKey(uid, k, 'reel-queue-media')))
      );
      for (const mediaKey of uniqueMediaKeys) {
        await deleteR2ObjectSafe(s3, config.bucketName, mediaKey);
      }
      await deleteR2ObjectSafe(s3, config.bucketName, key);

      res.json({ ok: true });
    }
  );

  // Background worker function callable by both /api/cron/photo-queue and server.ts interval
  const runGlobalPhotoQueueSweep = async (maxJobs = 5, maxItemsPerJob = 3) => {
    const { config } = getR2Status();
    if (!config) return { jobsChecked: 0, itemsProcessed: 0 };
    const s3 = getR2Client(config);
    const listed = await s3.send(
      new ListObjectsV2Command({
        Bucket: config.bucketName,
        Prefix: PHOTO_JOB_PREFIX,
        MaxKeys: 100,
      })
    );
    const keys = (listed.Contents || [])
      .map((obj) => obj.Key)
      .filter((k): k is string => Boolean(k && k.endsWith('.json')))
      .slice(0, maxJobs);

    let itemsProcessed = 0;
    for (const key of keys) {
      const outcome = await processPhotoJobByKey(s3, config, key, maxItemsPerJob);
      itemsProcessed += outcome.processed;
    }
    return { jobsChecked: keys.length, itemsProcessed };
  };

  // Slow background worker for Reels (at most 1 Reel per job per sweep, respecting cooldowns & multi-day backoff)
  const runGlobalReelQueueSweep = async (maxJobs = 5) => {
    const { config } = getR2Status();
    if (!config) return { jobsChecked: 0, itemsProcessed: 0 };
    const s3 = getR2Client(config);
    const listed = await s3.send(
      new ListObjectsV2Command({
        Bucket: config.bucketName,
        Prefix: REEL_JOB_PREFIX,
        MaxKeys: 100,
      })
    );
    const keys = (listed.Contents || [])
      .map((obj) => obj.Key)
      .filter((k): k is string => Boolean(k && k.endsWith('.json')))
      .slice(0, maxJobs);

    let itemsProcessed = 0;
    for (const key of keys) {
      const outcome = await processReelJobByKey(s3, config, key);
      itemsProcessed += outcome.processed;
    }
    return { jobsChecked: keys.length, itemsProcessed };
  };

  // Expose sweeps on app locals so server.ts can schedule background polling without duplicating R2 setup
  const appLocals = (app as unknown as { locals: Record<string, unknown> }).locals;
  appLocals.runPhotoQueueSweep = runGlobalPhotoQueueSweep;
  appLocals.runReelQueueSweep = runGlobalReelQueueSweep;

  // Check whether scheduled Reels have published on Facebook Graph API
  // Also backfills scheduled_publish_time and permalink_url when missing on older records.
  app.post(
    '/api/meta/reels/check-statuses',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.uid as string;
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (rawItems.length === 0) {
        res.json({ ok: true, updates: [] });
        return;
      }

      type CheckedReelItem = {
        postId: string;
        videoId: string;
        fbPageId: string;
        fbUserId: string;
        scheduledPublishTime: number | null;
      };

      const safeItems: CheckedReelItem[] = rawItems
        .slice(0, 25)
        .map((raw: unknown): CheckedReelItem | null => {
          const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
          if (!obj) return null;
          const postId =
            typeof obj.postId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(obj.postId.trim())
              ? obj.postId.trim()
              : null;
          const videoId =
            typeof obj.videoId === 'string' && /^[0-9]{5,32}$/.test(obj.videoId.trim())
              ? obj.videoId.trim()
              : null;
          const fbPageId = isValidMetaPageId(obj.fbPageId);
          const fbUserId = isValidMetaId(obj.fbUserId);
          const rawSched = Number(obj.scheduledPublishTime);
          const scheduledPublishTime =
            Number.isInteger(rawSched) && rawSched > 0 && rawSched <= 4102444800
              ? rawSched
              : null;
          if (!postId || !videoId || !fbPageId || !fbUserId) return null;
          return { postId, videoId, fbPageId, fbUserId, scheduledPublishTime };
        })
        .filter((it: CheckedReelItem | null): it is CheckedReelItem => it !== null);

      if (safeItems.length === 0) {
        res.json({ ok: true, updates: [] });
        return;
      }

      // Build user token map from RAM vault + optional sealed tokens from request
      sweepExpiredAccountTokens();
      const userTokenByFbUser = new Map<string, string>();
      const rawAccounts = Array.isArray(req.body?.accounts) ? req.body.accounts : [];
      for (const rawAcc of rawAccounts.slice(0, 20)) {
        const obj =
          rawAcc && typeof rawAcc === 'object' ? (rawAcc as Record<string, unknown>) : null;
        if (!obj) continue;
        const fbUserId = isValidMetaId(obj.fbUserId);
        if (!fbUserId) continue;
        const cached = accountTokenVault.get(`${uid}:${fbUserId}`);
        if (cached && cached.uid === uid) {
          userTokenByFbUser.set(fbUserId, cached.accessToken);
        } else {
          const unsealed = unsealMetaToken(uid, fbUserId, obj.sealedToken);
          if (unsealed) {
            cacheAccountToken(uid, fbUserId, unsealed);
            userTokenByFbUser.set(fbUserId, unsealed);
          }
        }
      }

      for (const it of safeItems) {
        if (!userTokenByFbUser.has(it.fbUserId)) {
          const cached = accountTokenVault.get(`${uid}:${it.fbUserId}`);
          if (cached && cached.uid === uid) {
            userTokenByFbUser.set(it.fbUserId, cached.accessToken);
          }
        }
      }

      // Resolve Page Access Tokens once per unique (fbUserId, fbPageId)
      const pageTokenByKey = new Map<string, string | null>();
      const uniquePagePairs = new Map<string, { fbUserId: string; fbPageId: string }>();
      for (const it of safeItems) {
        const key = `${it.fbUserId}:${it.fbPageId}`;
        if (!uniquePagePairs.has(key) && userTokenByFbUser.has(it.fbUserId)) {
          uniquePagePairs.set(key, { fbUserId: it.fbUserId, fbPageId: it.fbPageId });
        }
      }

      await Promise.all(
        Array.from(uniquePagePairs.entries()).map(async ([key, pair]) => {
          const userToken = userTokenByFbUser.get(pair.fbUserId);
          if (!userToken) {
            pageTokenByKey.set(key, null);
            return;
          }
          const directPageRes = await fetchGraphJson<{
            id?: string;
            access_token?: string;
          }>(`/${encodeURIComponent(pair.fbPageId)}?fields=id,access_token`, userToken);
          if (directPageRes.ok && directPageRes.data.access_token) {
            pageTokenByKey.set(key, directPageRes.data.access_token);
            return;
          }
          const mePageRes = await fetchGraphJson<{ id?: string }>('/me?fields=id', userToken);
          if (mePageRes.ok && String(mePageRes.data.id ?? '') === pair.fbPageId) {
            pageTokenByKey.set(key, userToken);
            return;
          }
          pageTokenByKey.set(key, null);
        })
      );

      const parseUnixSeconds = (val: unknown): number | null => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          const sec = Math.floor(val > 1e12 ? val / 1000 : val);
          return sec > 0 && sec <= 4102444800 ? sec : null;
        }
        if (typeof val === 'string' && val.trim()) {
          if (/^\d{9,13}$/.test(val.trim())) {
            const num = Number(val.trim());
            const sec = Math.floor(num > 1e12 ? num / 1000 : num);
            return sec > 0 && sec <= 4102444800 ? sec : null;
          }
          const parsedMs = Date.parse(val);
          if (Number.isFinite(parsedMs)) {
            const sec = Math.floor(parsedMs / 1000);
            return sec > 0 && sec <= 4102444800 ? sec : null;
          }
        }
        return null;
      };

      type MetaVideoCheckResponse = {
        id?: string;
        permalink_url?: string;
        published?: boolean;
        scheduled_publish_time?: number | string;
        status?: {
          video_status?: string;
          publishing_phase?: {
            status?: string;
            publish_status?: string;
            publish_time?: number | string;
          };
        };
      };

      const nowSec = Math.floor(Date.now() / 1000);
      const updates: Array<{
        postId: string;
        status: 'published' | 'scheduled';
        scheduledPublishTime?: number;
        permalinkUrl?: string;
      }> = [];

      let cursor = 0;
      const workerCount = Math.min(4, safeItems.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < safeItems.length) {
            const item = safeItems[cursor++];
            const pageToken = pageTokenByKey.get(`${item.fbUserId}:${item.fbPageId}`);
            if (!pageToken) continue;

            const infoRes = await fetchGraphJson<MetaVideoCheckResponse>(
              `/${encodeURIComponent(item.videoId)}?fields=id,permalink_url,published,scheduled_publish_time,status`,
              pageToken
            );
            if (!infoRes.ok) continue;

            const d = infoRes.data;
            const metaScheduled =
              parseUnixSeconds(d.scheduled_publish_time) ??
              parseUnixSeconds(d.status?.publishing_phase?.publish_time);
            const effectiveScheduled = metaScheduled ?? item.scheduledPublishTime ?? 0;

            const publishStatus = String(
              d.status?.publishing_phase?.publish_status ?? ''
            ).toLowerCase();
            const publishingStatus = String(
              d.status?.publishing_phase?.status ?? ''
            ).toLowerCase();
            const videoStatus = String(d.status?.video_status ?? '').toLowerCase();

            let nextStatus: 'published' | 'scheduled' = 'scheduled';
            if (d.published === true || publishStatus === 'published') {
              nextStatus = 'published';
            } else if (d.published === false || publishStatus === 'scheduled') {
              nextStatus = 'scheduled';
            } else if (
              effectiveScheduled > 0 &&
              effectiveScheduled <= nowSec &&
              (publishingStatus === 'complete' || videoStatus === 'ready')
            ) {
              nextStatus = 'published';
            }

            const permalinkUrl = extractSafePermalink(d.permalink_url) ?? undefined;
            const entry: {
              postId: string;
              status: 'published' | 'scheduled';
              scheduledPublishTime?: number;
              permalinkUrl?: string;
            } = {
              postId: item.postId,
              status: nextStatus,
            };
            if (metaScheduled) {
              entry.scheduledPublishTime = metaScheduled;
            }
            if (permalinkUrl) {
              entry.permalinkUrl = permalinkUrl;
            }
            updates.push(entry);
          }
        })
      );

      res.json({ ok: true, updates });
    }
  );

  function verifyCronSecret(req: Request, res: Response): boolean {
    const expectedSecret = process.env.CRON_SECRET?.trim() || '';
    if (!expectedSecret) {
      res.status(503).json({
        error: 'CRON_SECRET is not configured on this server.',
      });
      return false;
    }

    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(expectedSecret, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'Unauthorized cron request.' });
      return false;
    }
    return true;
  }

  // Protected cron endpoint for Vercel Cron or external cron schedulers (requires CRON_SECRET)
  app.get('/api/cron/photo-queue', async (req: Request, res: Response) => {
    if (!verifyCronSecret(req, res)) return;
    try {
      const result = await runGlobalPhotoQueueSweep(10, 4);
      res.json({ ok: true, ...result });
    } catch {
      res.status(500).json({ error: 'Failed to process background photo queue.' });
    }
  });

  // Protected cron endpoint for slow multi-day Reel queue (requires CRON_SECRET)
  app.get('/api/cron/reel-queue', async (req: Request, res: Response) => {
    if (!verifyCronSecret(req, res)) return;
    try {
      const result = await runGlobalReelQueueSweep(6);
      res.json({ ok: true, ...result });
    } catch {
      res.status(500).json({ error: 'Failed to process background Reel queue.' });
    }
  });

  // Return JSON 404 for unknown API paths instead of falling through to SPA HTML
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Return JSON error payloads instead of HTML stack traces for unhandled errors
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg =
      err instanceof Error && err.message
        ? err.message.slice(0, 220)
        : 'Internal server error.';
    if (!res.headersSent) {
      res.status(500).json({ error: msg });
    }
  });

  return app;
}
