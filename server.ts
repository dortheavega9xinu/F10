import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const FETCH_TIMEOUT_MS = 10_000;
const REEL_UPLOAD_TIMEOUT_MS = 120_000;
const MAX_REEL_BYTES = 100 * 1024 * 1024; // 100 MB test limit
const REEL_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_REEL_SESSIONS = 50;
const ACCOUNT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours in-memory session
const MAX_CACHED_ACCOUNTS = 200;
const MAX_PAGES_TO_FETCH = 200;
const MAX_INSIGHTS_CONCURRENCY = 20;

// Server-only AES-256-GCM key for sealing Meta tokens stored in Firestore fbTokens.
// Set TOKEN_ENCRYPTION_KEY in Secrets so sealed tokens persist across server restarts.
const RAW_TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY?.trim() || '';
const HAS_PERSISTENT_ENCRYPTION_KEY = RAW_TOKEN_ENCRYPTION_KEY.length > 0;
const TOKEN_SEAL_KEY = HAS_PERSISTENT_ENCRYPTION_KEY
  ? crypto.createHash('sha256').update(RAW_TOKEN_ENCRYPTION_KEY).digest()
  : crypto.randomBytes(32);

if (!HAS_PERSISTENT_ENCRYPTION_KEY) {
  console.warn(
    'TOKEN_ENCRYPTION_KEY is not set; using an ephemeral in-memory key for this run. Set TOKEN_ENCRYPTION_KEY in Secrets for persistent token decryption across restarts.'
  );
}

function sealMetaToken(uid: string, fbUserId: string, accessToken: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TOKEN_SEAL_KEY, iv);
  cipher.setAAD(Buffer.from(`${uid}:${fbUserId}`, 'utf8'));
  const encrypted = Buffer.concat([
    cipher.update(accessToken, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function unsealMetaToken(
  uid: string,
  fbUserId: string,
  sealedToken: unknown
): string | null {
  if (typeof sealedToken !== 'string') return null;
  const trimmed = sealedToken.trim();
  if (trimmed.length < 20 || trimmed.length > 4096) return null;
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
    decipher.setAAD(Buffer.from(`${uid}:${fbUserId}`, 'utf8'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    return validateAccessTokenInput(decrypted);
  } catch {
    return null;
  }
}

function isMetaTokenIssueCode(code?: number): boolean {
  return code === 190 || code === 10 || code === 200;
}

// Load ONLY projectId for stateless verifyIdToken() (no IAM required).
function loadFirebaseProjectId(): string {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const altConfigPath = path.resolve(__dirname, '..', 'firebase-applet-config.json');
  const target = fs.existsSync(configPath) ? configPath : altConfigPath;
  if (!fs.existsSync(target)) {
    throw new Error('Missing firebase-applet-config.json');
  }
  const parsed = JSON.parse(fs.readFileSync(target, 'utf-8')) as {
    projectId?: string;
  };
  if (!parsed.projectId) {
    throw new Error('firebase-applet-config.json missing projectId');
  }
  return parsed.projectId;
}

const firebaseAdminApp = getApps().length
  ? getApp()
  : initializeApp({ projectId: loadFirebaseProjectId() });

const adminAuth = getAdminAuth(firebaseAdminApp);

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
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.uid = decoded.uid;
    req.userEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
  }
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
  let reach30d = 0;
  let views30d = 0;
  let reelsCount = 0;
  let engagedUsers = 0;
  let insightsWarning = false;

  const insightsRes = await fetchGraphJson<{
    data?: { name?: string; values?: { value?: number | Record<string, number> }[] }[];
  }>(
    `/${encodeURIComponent(pageId)}/insights?metric=page_impressions_unique,page_video_views,page_post_engagements&period=days_28`,
    pageToken
  );

  if (insightsRes.ok && Array.isArray(insightsRes.data.data)) {
    for (const metric of insightsRes.data.data) {
      const latestVal = metric.values?.[metric.values.length - 1]?.value;
      const numeric = typeof latestVal === 'number' && Number.isFinite(latestVal) ? latestVal : 0;
      if (metric.name === 'page_impressions_unique') reach30d = Math.max(0, Math.round(numeric));
      if (metric.name === 'page_video_views') views30d = Math.max(0, Math.round(numeric));
      if (metric.name === 'page_post_engagements') engagedUsers = Math.max(0, Math.round(numeric));
    }
  } else {
    insightsWarning = true;
  }

  const reelsRes = await fetchGraphJson<{
    summary?: { total_count?: number };
    data?: unknown[];
  }>(`/${encodeURIComponent(pageId)}/video_reels?limit=1&summary=true`, pageToken);

  if (reelsRes.ok) {
    if (typeof reelsRes.data.summary?.total_count === 'number') {
      reelsCount = Math.max(0, Math.round(reelsRes.data.summary.total_count));
    } else if (Array.isArray(reelsRes.data.data)) {
      reelsCount = reelsRes.data.data.length;
    }
  }

  const engagementRate =
    reach30d > 0 && engagedUsers > 0
      ? Math.min(100, Number(((engagedUsers / reach30d) * 100).toFixed(2)))
      : 0;

  return { reach30d, views30d, reelsCount, engagementRate, insightsWarning };
}

async function createServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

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
          `/me/accounts?fields=id,name,category,username,fan_count,followers_count,is_published,access_token&limit=100${cursorQuery}`,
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
    const normalizedPages = await Promise.all(
      collectedPages.slice(0, MAX_PAGES_TO_FETCH).map(async (item, index) => {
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

        if (item.access_token && index < MAX_INSIGHTS_CONCURRENCY) {
          metrics = await fetchPageOptionalMetrics(item.id, item.access_token);
          if (metrics.insightsWarning) missingInsightsCount += 1;
        }

        return {
          fbPageId: String(item.id),
          name: String(item.name).slice(0, 120),
          handle: item.username ? `@${String(item.username).replace(/^@/, '')}` : '',
          category: String(item.category ?? 'General').slice(0, 60),
          status: item.is_published === false ? ('paused' as const) : ('active' as const),
          followers,
          reach30d: metrics.reach30d,
          views30d: metrics.views30d,
          engagementRate: metrics.engagementRate,
          reelsCount: metrics.reelsCount,
        };
      })
    );

    if (missingInsightsCount > 0) {
      warnings.push(
        'Some page insights could not be loaded. Add read_insights and pages_read_engagement permissions to your token for full reach and views.'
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

  // Short-lived in-memory Reel upload sessions (never persisted, purged after publish/cancel/TTL)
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

      // If user supplied a fresh token override for a known account, verify, cache, and seal it
      if (providedToken && fbUserId) {
        const meCheck = await fetchGraphJson<{ id?: string }>('/me?fields=id', providedToken);
        if (meCheck.ok && String(meCheck.data.id ?? '') === fbUserId) {
          cacheAccountToken(uid, fbUserId, providedToken);
          updatedSealedToken = sealMetaToken(uid, fbUserId, providedToken);
          updatedTokenHint = maskTokenHint(providedToken);
        }
      }

      // First try fetching the Page token directly via User/System User token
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
        // Fallback: user may have pasted a direct Page Access Token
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

      // Initialize Meta Reel upload phase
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
      reelSessions.set(sessionId, {
        uid,
        pageId,
        pageName,
        pageAccessToken,
        videoId: String(startRes.data.video_id).slice(0, 120),
        uploadUrl: safeUploadUrl,
        uploaded: false,
        expiresAt: Date.now() + REEL_SESSION_TTL_MS,
      });

      res.json({
        sessionId,
        videoId: String(startRes.data.video_id).slice(0, 120),
        pageName,
        sealedToken: updatedSealedToken,
        tokenHint: updatedTokenHint,
      });
    }
  );

  // Step 2: Upload raw MP4/MOV video binary to Meta rupload.facebook.com
  app.post(
    '/api/meta/reels/upload',
    requireFirebaseAuth,
    express.raw({
      type: ['video/*', 'application/octet-stream'],
      limit: `${Math.floor(MAX_REEL_BYTES / (1024 * 1024))}mb`,
    }),
    async (req: AuthenticatedRequest, res: Response) => {
      sweepExpiredReelSessions();
      const sessionId = isValidSessionId(req.query.sessionId);
      if (!sessionId) {
        res.status(400).json({ error: 'Invalid upload session ID.' });
        return;
      }

      const session = reelSessions.get(sessionId);
      if (!session || session.uid !== req.uid) {
        res.status(404).json({ error: 'Upload session not found or expired. Please start again.' });
        return;
      }

      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: 'No video file data received.' });
        return;
      }

      if (req.body.length > MAX_REEL_BYTES) {
        res.status(413).json({ error: 'Video exceeds the 100 MB test upload limit.' });
        return;
      }

      try {
        const uploadRes = await fetch(session.uploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `OAuth ${session.pageAccessToken}`,
            offset: '0',
            file_size: String(req.body.length),
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(req.body),
          signal: AbortSignal.timeout(REEL_UPLOAD_TIMEOUT_MS),
        });

        let payload: unknown = null;
        try {
          payload = await uploadRes.json();
        } catch {
          payload = null;
        }

        if (!uploadRes.ok) {
          const errPayload = payload as GraphErrorPayload | null;
          res.status(400).json({
            error: formatMetaErrorMessage(errPayload, uploadRes.status),
          });
          return;
        }

        session.uploaded = true;
        session.expiresAt = Date.now() + REEL_SESSION_TTL_MS;
        res.json({
          ok: true,
          videoId: session.videoId,
        });
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === 'TimeoutError';
        res.status(504).json({
          error: isTimeout
            ? 'Video upload to Facebook timed out. Try a smaller test clip.'
            : 'Network error while uploading video bytes to Facebook.',
        });
      }
    }
  );

  // Step 3: Finish upload & publish (or save as draft) Reel on the Page
  app.post(
    '/api/meta/reels/publish',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      sweepExpiredReelSessions();
      const sessionId = isValidSessionId(req.body?.sessionId);
      if (!sessionId) {
        res.status(400).json({ error: 'Invalid upload session ID.' });
        return;
      }

      const session = reelSessions.get(sessionId);
      if (!session || session.uid !== req.uid) {
        res.status(404).json({ error: 'Upload session not found or expired. Please start again.' });
        return;
      }

      if (!session.uploaded) {
        res.status(400).json({ error: 'Video bytes have not been uploaded yet.' });
        return;
      }

      const rawCaption = typeof req.body?.description === 'string' ? req.body.description : '';
      const description = rawCaption.trim().slice(0, 2200);
      const videoState = req.body?.videoState === 'DRAFT' ? 'DRAFT' : 'PUBLISHED';

      const finishRes = await postGraphForm<{
        success?: boolean;
        post_id?: string;
        message?: string;
      }>(`/${session.pageId}/video_reels`, session.pageAccessToken, {
        upload_phase: 'finish',
        video_id: session.videoId,
        video_state: videoState,
        ...(description ? { description } : {}),
      });

      if (!finishRes.ok) {
        res.status(finishRes.status >= 500 ? 500 : 400).json({
          error: finishRes.message,
        });
        return;
      }

      // Best-effort check for permalink URL before purging token from memory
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
        permalinkUrl: permalinkUrl ?? null,
        success: Boolean(finishRes.data.success ?? true),
      };

      // Purge page access token from memory immediately after publish
      reelSessions.delete(sessionId);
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

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      plugins: [
        {
          name: 'disable-vite-hmr-client',
          enforce: 'post',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs')) {
              return code.replace(
                /async connect\(handlers\)\s*\{[\s\S]*?wsTransport\.send\(data\);\s*\}/,
                'async connect() {}, async disconnect() {}, send() {}'
              );
            }
            return null;
          },
        },
      ],
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname);
    const publicDir = fs.existsSync(path.join(distDir, 'index.html'))
      ? distDir
      : path.resolve(__dirname, 'dist');
    app.use(express.static(publicDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`F10 server listening on port ${port}`);
  });
}

void createServer();
