import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';

export type FbAccountStatus = 'connected' | 'token_expiring' | 'disconnected';
export type FbPageStatus = 'active' | 'paused' | 'restricted';
export type FbConnectionType = 'token' | 'manual';

export interface FbAccount {
  id: string;
  ownerId: string;
  name: string;
  fbUserId?: string;
  contact?: string;
  tokenHint?: string;
  connectionType?: FbConnectionType;
  status: FbAccountStatus;
  lastCheckedAt: Timestamp | null;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface FbPage {
  id: string;
  ownerId: string;
  accountId: string;
  name: string;
  handle?: string;
  fbPageId?: string;
  pictureUrl?: string;
  category: string;
  status: FbPageStatus;
  tags: string[];
  followers: number;
  reach30d: number;
  views30d: number;
  engagementRate: number;
  reelsCount: number;
  lastSyncedAt: Timestamp | null;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export const MAX_PAGE_TAGS = 10;
export const MAX_PAGE_TAG_LEN = 28;

export function sanitizePageTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const normalized = entry.replace(/\s+/g, ' ').trim().slice(0, MAX_PAGE_TAG_LEN);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(normalized);
    if (clean.length >= MAX_PAGE_TAGS) break;
  }
  return clean;
}

export interface SyncedMetaPage {
  fbPageId: string;
  name: string;
  handle: string;
  pictureUrl?: string;
  category: string;
  status: FbPageStatus;
  followers: number;
  reach30d: number;
  views30d: number;
  engagementRate: number;
  reelsCount: number;
}

export interface SyncMetaResult {
  account: {
    fbUserId: string;
    name: string;
    tokenHint: string;
    status: FbAccountStatus;
  };
  pages: SyncedMetaPage[];
  warnings: string[];
  sealedToken?: string | null;
  persistentEncryption?: boolean;
}

export interface FbTokenVaultRecord {
  id: string;
  ownerId: string;
  fbUserId: string;
  sealedToken: string;
  tokenHint?: string;
}

export class MetaTokenError extends Error {
  tokenIssue: boolean;
  status: number;
  constructor(message: string, tokenIssue: boolean, status = 400) {
    super(message);
    this.name = 'MetaTokenError';
    this.tokenIssue = tokenIssue;
    this.status = status;
  }
}

function makeDocId(prefix: string): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${hex}`;
}

function sanitizeIdFragment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

const META_GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const META_FETCH_TIMEOUT_MS = 10_000;
const META_MAX_PAGES = 200;
const META_INSIGHTS_CONCURRENCY = 6;
const META_MAX_INSIGHTS_PAGES = 100;

interface MetaGraphErrorBody {
  error?: {
    message?: string;
    code?: number;
  };
}

interface MetaGraphPageItem {
  id?: string;
  name?: string;
  category?: string;
  username?: string;
  fan_count?: number;
  followers_count?: number;
  is_published?: boolean;
  access_token?: string;
  picture?: { data?: { url?: string } };
}

function isMissingApiRoute(status: number, payload: unknown): boolean {
  if (status !== 404) return false;
  return !(typeof payload === 'object' && payload !== null && 'error' in payload);
}

function isMetaTokenErrorCode(code?: number): boolean {
  return code === 190 || code === 10 || code === 200;
}

function formatMetaGraphError(payload: MetaGraphErrorBody | null, status: number): string {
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

function maskTokenHintClient(token: string): string {
  return `••••${token.trim().slice(-4)}`;
}

async function fetchMetaGraphDirect<T>(
  endpointPath: string,
  bearerToken: string
): Promise<{ ok: true; data: T } | { ok: false; status: number; code?: number; message: string }> {
  try {
    const res = await fetch(`${META_GRAPH_BASE}${endpointPath}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
    });

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (!res.ok) {
      const errBody = body as MetaGraphErrorBody | null;
      return {
        ok: false,
        status: res.status,
        code: errBody?.error?.code,
        message: formatMetaGraphError(errBody, res.status),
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

async function syncMetaDirectlyFromBrowser(accessToken: string): Promise<SyncMetaResult> {
  const cleanToken = accessToken.trim();
  if (cleanToken.length < 20 || cleanToken.length > 2048 || /\s/.test(cleanToken)) {
    throw new MetaTokenError('Please paste a valid Facebook access token.', true, 400);
  }

  const meRes = await fetchMetaGraphDirect<{ id?: string; name?: string }>(
    '/me?fields=id,name',
    cleanToken
  );

  if (!meRes.ok || !meRes.data.id) {
    const isTokenIssue = !meRes.ok ? isMetaTokenErrorCode(meRes.code) : true;
    throw new MetaTokenError(
      meRes.ok ? 'Unable to verify Facebook profile.' : meRes.message,
      isTokenIssue,
      !meRes.ok ? (isTokenIssue ? 401 : meRes.status) : 400
    );
  }

  const fbUserId = String(meRes.data.id);
  const fbUserName = String(meRes.data.name ?? 'Facebook Account');

  const collectedPages: MetaGraphPageItem[] = [];
  let afterCursor: string | null = null;
  let pagesPermissionWarning = false;

  type DirectAccountsResponse = {
    data?: MetaGraphPageItem[];
    paging?: { cursors?: { after?: string }; next?: string };
  };

  for (let pageLoop = 0; pageLoop < 4; pageLoop++) {
    const cursorQuery: string = afterCursor ? `&after=${encodeURIComponent(afterCursor)}` : '';
    const pagesRes:
      | { ok: true; data: DirectAccountsResponse }
      | { ok: false; status: number; code?: number; message: string } =
      await fetchMetaGraphDirect<DirectAccountsResponse>(
        `/me/accounts?fields=id,name,category,username,fan_count,followers_count,is_published,access_token,picture.type(normal){url}&limit=100${cursorQuery}`,
        cleanToken
      );

    if (!pagesRes.ok) {
      if (pageLoop === 0) pagesPermissionWarning = true;
      break;
    }

    const batch = Array.isArray(pagesRes.data.data) ? pagesRes.data.data : [];
    for (const item of batch) {
      if (item && item.id && item.name) {
        collectedPages.push(item);
      }
    }

    if (
      collectedPages.length >= META_MAX_PAGES ||
      !pagesRes.data.paging?.next ||
      !pagesRes.data.paging?.cursors?.after
    ) {
      break;
    }
    afterCursor = pagesRes.data.paging.cursors.after;
  }

  const warnings: string[] = [
    'Synced directly via Facebook Graph API because the server sync endpoint was unavailable (404). For encrypted token persistence and Reel uploads, use the refreshed dev preview.',
  ];

  if (pagesPermissionWarning) {
    warnings.push(
      'Could not list Pages. Make sure your token includes the pages_show_list permission.'
    );
  }

  type InsightMetricEntry = {
    name?: string;
    values?: { value?: number | Record<string, number> | null }[];
  };
  type InsightsListResponse = { data?: InsightMetricEntry[] };

  const extractLatestInsight = (entry: InsightMetricEntry | undefined): number | null => {
    if (!entry || !Array.isArray(entry.values)) return null;
    for (let i = entry.values.length - 1; i >= 0; i--) {
      const val = entry.values[i]?.value;
      if (typeof val === 'number' && Number.isFinite(val)) {
        return Math.max(0, Math.round(val));
      }
    }
    return null;
  };

  const fetchSingleInsight = async (
    pageId: string,
    metric: string,
    pageToken: string
  ): Promise<{ ok: true; value: number | null } | { ok: false }> => {
    const res = await fetchMetaGraphDirect<InsightsListResponse>(
      `/${encodeURIComponent(pageId)}/insights?metric=${encodeURIComponent(metric)}&period=days_28`,
      pageToken
    );
    if (!res.ok) return { ok: false };
    const entry = Array.isArray(res.data.data)
      ? res.data.data.find((m) => m.name === metric)
      : undefined;
    return { ok: true, value: extractLatestInsight(entry) };
  };

  let missingInsightsCount = 0;
  let skippedInsightsCount = 0;
  const targetPages = collectedPages.slice(0, META_MAX_PAGES);
  const pages = new Array<SyncedMetaPage>(targetPages.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(META_INSIGHTS_CONCURRENCY, targetPages.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < targetPages.length) {
        const index = nextIdx++;
        const item = targetPages[index];
        const pageId = String(item.id);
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

        let reach: number | null = null;
        let views: number | null = null;
        let engagedUsers: number | null = null;
        let reelsCount = 0;

        if (item.access_token) {
          if (index < META_MAX_INSIGHTS_PAGES) {
            const modernRes = await fetchMetaGraphDirect<InsightsListResponse>(
              `/${encodeURIComponent(pageId)}/insights?metric=page_media_view,page_total_media_view_unique&period=days_28`,
              item.access_token
            );
            if (modernRes.ok && Array.isArray(modernRes.data.data)) {
              for (const metric of modernRes.data.data) {
                const numeric = extractLatestInsight(metric);
                if (metric.name === 'page_total_media_view_unique' && numeric !== null) {
                  reach = numeric;
                }
                if (metric.name === 'page_media_view' && numeric !== null) {
                  views = numeric;
                }
              }
            } else {
              const [uniqueRes, mediaViewRes] = await Promise.all([
                fetchSingleInsight(pageId, 'page_total_media_view_unique', item.access_token),
                fetchSingleInsight(pageId, 'page_media_view', item.access_token),
              ]);
              if (uniqueRes.ok && uniqueRes.value !== null) reach = uniqueRes.value;
              if (mediaViewRes.ok && mediaViewRes.value !== null) views = mediaViewRes.value;
            }

            if (reach === null) {
              const legacyReach = await fetchSingleInsight(
                pageId,
                'page_impressions_unique',
                item.access_token
              );
              if (legacyReach.ok && legacyReach.value !== null) reach = legacyReach.value;
            }
            if (views === null) {
              const legacyViews = await fetchSingleInsight(
                pageId,
                'page_video_views',
                item.access_token
              );
              if (legacyViews.ok && legacyViews.value !== null) views = legacyViews.value;
            }

            const engRes = await fetchSingleInsight(
              pageId,
              'page_post_engagements',
              item.access_token
            );
            if (engRes.ok && engRes.value !== null) {
              engagedUsers = engRes.value;
            }

            if (reach === null && views === null && engagedUsers === null) {
              missingInsightsCount += 1;
            }

            const reelsRes = await fetchMetaGraphDirect<{
              summary?: { total_count?: number };
              data?: unknown[];
            }>(
              `/${encodeURIComponent(pageId)}/video_reels?fields=id&limit=100&summary=true`,
              item.access_token
            );
            if (reelsRes.ok) {
              if (typeof reelsRes.data.summary?.total_count === 'number') {
                reelsCount = Math.max(0, Math.round(reelsRes.data.summary.total_count));
              } else if (Array.isArray(reelsRes.data.data)) {
                reelsCount = reelsRes.data.data.length;
              }
            }
          } else {
            skippedInsightsCount += 1;
          }
        }

        const reach30d = reach ?? 0;
        const views30d = views ?? 0;
        const engBase = reach30d > 0 ? reach30d : views30d;
        const engagementRate =
          engBase > 0 && engagedUsers !== null && engagedUsers > 0
            ? Math.min(100, Number(((engagedUsers / engBase) * 100).toFixed(2)))
            : 0;

        const rawPic = item.picture?.data?.url;
        const pictureUrl =
          typeof rawPic === 'string' &&
          rawPic.startsWith('https://') &&
          rawPic.length <= 1000
            ? rawPic
            : undefined;

        pages[index] = {
          fbPageId: pageId,
          name: String(item.name).slice(0, 120),
          handle: item.username ? `@${String(item.username).replace(/^@/, '')}` : '',
          ...(pictureUrl ? { pictureUrl } : {}),
          category: String(item.category ?? 'General').slice(0, 60),
          status: item.is_published === false ? ('paused' as const) : ('active' as const),
          followers,
          reach30d,
          views30d,
          engagementRate,
          reelsCount,
        };
      }
    })
  );

  if (missingInsightsCount > 0) {
    warnings.push(
      `Insights could not be loaded for ${missingInsightsCount} page(s). Ensure your token includes read_insights and pages_read_engagement permissions.`
    );
  }

  if (skippedInsightsCount > 0) {
    warnings.push(
      `Insights were fetched for the first ${META_MAX_INSIGHTS_PAGES} pages; ${skippedInsightsCount} additional page(s) were synced with follower counts only.`
    );
  }

  if (!pagesPermissionWarning && pages.length === 0) {
    warnings.push(
      'Token is valid, but Facebook returned 0 Pages for this account. Verify pages_show_list permission and Page selection.'
    );
  }

  return {
    account: {
      fbUserId,
      name: fbUserName,
      tokenHint: maskTokenHintClient(cleanToken),
      status: 'connected',
    },
    pages,
    warnings,
    sealedToken: null,
    persistentEncryption: false,
  };
}

export async function callMetaSyncApi(accessToken: string): Promise<SyncMetaResult> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in again before connecting a Facebook token.');
  }
  const idToken = await currentUser.getIdToken();

  const res = await fetch('/api/meta/sync', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ accessToken: accessToken.trim() }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    if (isMissingApiRoute(res.status, payload)) {
      return syncMetaDirectlyFromBrowser(accessToken);
    }
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Server sync endpoint returned an unexpected response (status ${res.status}).`;
    const isTokenIssue =
      typeof payload === 'object' && payload !== null && 'tokenIssue' in payload
        ? Boolean((payload as { tokenIssue: unknown }).tokenIssue)
        : res.status === 401;
    throw new MetaTokenError(errMsg, isTokenIssue, res.status);
  }

  return payload as SyncMetaResult;
}

export async function fetchSealedTokens(
  userId: string
): Promise<FbTokenVaultRecord[]> {
  const path = `users/${userId}/fbTokens`;
  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', userId),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((docSnap) => {
        const d = docSnap.data();
        return {
          id: String(d.id ?? docSnap.id),
          ownerId: String(d.ownerId ?? userId),
          fbUserId: String(d.fbUserId ?? ''),
          sealedToken: String(d.sealedToken ?? ''),
          tokenHint: typeof d.tokenHint === 'string' ? d.tokenHint : undefined,
        };
      })
      .filter((item) => item.fbUserId && item.sealedToken);
  } catch {
    return [];
  }
}

export async function saveSealedToken(params: {
  userId: string;
  accountId: string;
  fbUserId: string;
  sealedToken: string;
  tokenHint?: string;
}): Promise<void> {
  const cleanFbUserId = params.fbUserId.trim();
  if (!/^\d{5,32}$/.test(cleanFbUserId)) return;
  if (!params.sealedToken.startsWith('v1:')) return;

  const path = `users/${params.userId}/fbTokens/${params.accountId}`;
  const payload: Record<string, unknown> = {
    id: params.accountId,
    ownerId: params.userId,
    fbUserId: cleanFbUserId,
    sealedToken: params.sealedToken.slice(0, 4096),
    updatedAt: serverTimestamp(),
  };
  if (params.tokenHint) {
    payload.tokenHint = params.tokenHint.slice(0, 16);
  }

  try {
    await setDoc(doc(db, path), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteSealedToken(
  userId: string,
  accountId: string
): Promise<void> {
  const path = `users/${userId}/fbTokens/${accountId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch {
    // Ignore missing doc on delete
  }
}

export async function hydrateServerTokens(
  records: FbTokenVaultRecord[]
): Promise<{
  ready: ReadyMetaAccount[];
  missing: string[];
  persistentEncryption: boolean;
}> {
  if (records.length === 0) {
    return { ready: [], missing: [], persistentEncryption: true };
  }
  try {
    const idToken = await getFreshFirebaseIdToken();
    const res = await fetch('/api/meta/accounts/hydrate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        accounts: records.map((r) => ({
          fbUserId: r.fbUserId,
          sealedToken: r.sealedToken,
        })),
      }),
    });
    if (!res.ok) {
      return { ready: [], missing: [], persistentEncryption: false };
    }
    const payload = (await res.json()) as {
      ready?: ReadyMetaAccount[];
      missing?: string[];
      persistentEncryption?: boolean;
    };
    return {
      ready: Array.isArray(payload.ready) ? payload.ready : [],
      missing: Array.isArray(payload.missing) ? payload.missing : [],
      persistentEncryption: Boolean(payload.persistentEncryption),
    };
  } catch {
    return { ready: [], missing: [], persistentEncryption: false };
  }
}

export async function syncSavedMetaAccount(params: {
  fbUserId: string;
  sealedToken?: string;
}): Promise<SyncMetaResult> {
  const idToken = await getFreshFirebaseIdToken();
  const body: Record<string, string> = {
    fbUserId: params.fbUserId.trim(),
  };
  if (params.sealedToken) {
    body.sealedToken = params.sealedToken;
  }

  const res = await fetch('/api/meta/accounts/sync-saved', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(body),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    if (isMissingApiRoute(res.status, payload)) {
      throw new MetaTokenError(
        'Server sync endpoint is unavailable on this preview (status 404). Refresh the dev preview and try again.',
        false,
        404
      );
    }
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Server sync endpoint returned an unexpected response (status ${res.status}).`;
    const isTokenIssue =
      typeof payload === 'object' && payload !== null && 'tokenIssue' in payload
        ? Boolean((payload as { tokenIssue: unknown }).tokenIssue)
        : res.status === 401;
    throw new MetaTokenError(errMsg, isTokenIssue, res.status);
  }

  return payload as SyncMetaResult;
}

export async function saveSyncedMetaAccount(params: {
  userId: string;
  syncResult: SyncMetaResult;
  customLabel?: string;
  existingAccount?: FbAccount | null;
  existingPages: FbPage[];
}): Promise<{ accountId: string; syncedPagesCount: number }> {
  const { userId, syncResult, customLabel, existingAccount, existingPages } = params;
  const safeFbUserId = sanitizeIdFragment(syncResult.account.fbUserId);
  const accountId =
    existingAccount?.id ?? (safeFbUserId ? `fb_acc_${safeFbUserId}` : makeDocId('acc'));
  const accountPath = `users/${userId}/fbAccounts/${accountId}`;
  const displayName = (customLabel?.trim() || syncResult.account.name).slice(0, 120);

  // Step 1: Write parent account document first so Firestore exists() check on fbPages passes
  if (existingAccount) {
    try {
      await updateDoc(doc(db, accountPath), {
        name: displayName,
        fbUserId: syncResult.account.fbUserId.slice(0, 120),
        tokenHint: syncResult.account.tokenHint.slice(0, 16),
        connectionType: 'token',
        status: 'connected',
        lastCheckedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, accountPath);
    }
  } else {
    try {
      await setDoc(doc(db, accountPath), {
        id: accountId,
        ownerId: userId,
        name: displayName,
        fbUserId: syncResult.account.fbUserId.slice(0, 120),
        tokenHint: syncResult.account.tokenHint.slice(0, 16),
        connectionType: 'token',
        status: 'connected',
        lastCheckedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, accountPath);
    }
  }

  // Persist server-sealed AES-256-GCM ciphertext (never plaintext token)
  if (syncResult.sealedToken) {
    await saveSealedToken({
      userId,
      accountId,
      fbUserId: syncResult.account.fbUserId,
      sealedToken: syncResult.sealedToken,
      tokenHint: syncResult.account.tokenHint,
    });
  }

  // Step 2: Upsert all synced Facebook Pages in batches (<= 400 ops per batch)
  const existingByFbPageId = new Map(
    existingPages
      .filter((p) => p.accountId === accountId && p.fbPageId)
      .map((p) => [p.fbPageId as string, p])
  );

  const chunks: SyncedMetaPage[][] = [];
  for (let i = 0; i < syncResult.pages.length; i += 400) {
    chunks.push(syncResult.pages.slice(i, i + 400));
  }

  for (const chunk of chunks) {
    const batch = writeBatch(db);
    for (const pg of chunk) {
      const existingPage = existingByFbPageId.get(pg.fbPageId);
      const safePageId = sanitizeIdFragment(pg.fbPageId);
      const pageDocId =
        existingPage?.id ?? (safePageId ? `fb_pg_${safePageId}` : makeDocId('pg'));
      const pagePath = `users/${userId}/fbPages/${pageDocId}`;

      if (existingPage) {
        const updatePayload: Record<string, unknown> = {
          name: pg.name.slice(0, 120),
          category: (pg.category || 'General').slice(0, 60),
          status: pg.status,
          followers: Math.max(0, Math.round(pg.followers)),
          reach30d: Math.max(0, Math.round(pg.reach30d)),
          views30d: Math.max(0, Math.round(pg.views30d)),
          engagementRate: Math.max(0, Math.min(100, Number(pg.engagementRate.toFixed(2)))),
          reelsCount: Math.max(0, Math.round(pg.reelsCount)),
          lastSyncedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (pg.handle) updatePayload.handle = pg.handle.slice(0, 120);
        if (pg.fbPageId) updatePayload.fbPageId = pg.fbPageId.slice(0, 120);
        if (pg.pictureUrl && pg.pictureUrl.startsWith('https://') && pg.pictureUrl.length <= 1000) {
          updatePayload.pictureUrl = pg.pictureUrl;
        }
        batch.update(doc(db, pagePath), updatePayload);
      } else {
        const createPayload: Record<string, unknown> = {
          id: pageDocId,
          ownerId: userId,
          accountId,
          name: pg.name.slice(0, 120),
          fbPageId: pg.fbPageId.slice(0, 120),
          category: (pg.category || 'General').slice(0, 60),
          status: pg.status,
          followers: Math.max(0, Math.round(pg.followers)),
          reach30d: Math.max(0, Math.round(pg.reach30d)),
          views30d: Math.max(0, Math.round(pg.views30d)),
          engagementRate: Math.max(0, Math.min(100, Number(pg.engagementRate.toFixed(2)))),
          reelsCount: Math.max(0, Math.round(pg.reelsCount)),
          lastSyncedAt: serverTimestamp(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (pg.handle) createPayload.handle = pg.handle.slice(0, 120);
        if (pg.pictureUrl && pg.pictureUrl.startsWith('https://') && pg.pictureUrl.length <= 1000) {
          createPayload.pictureUrl = pg.pictureUrl;
        }
        batch.set(doc(db, pagePath), createPayload);
      }
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `users/${userId}/fbPages`);
    }
  }

  return {
    accountId,
    syncedPagesCount: syncResult.pages.length,
  };
}

export async function fetchWorkspaceData(userId: string): Promise<{
  accounts: FbAccount[];
  pages: FbPage[];
}> {
  const accountsPath = `users/${userId}/fbAccounts`;
  const pagesPath = `users/${userId}/fbPages`;

  let accounts: FbAccount[] = [];
  try {
    const q = query(
      collection(db, accountsPath),
      where('ownerId', '==', userId),
      limit(100)
    );
    const snap = await getDocs(q);
    accounts = snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: String(d.id ?? docSnap.id),
        ownerId: String(d.ownerId ?? userId),
        name: String(d.name ?? ''),
        fbUserId: typeof d.fbUserId === 'string' ? d.fbUserId : undefined,
        contact: typeof d.contact === 'string' ? d.contact : undefined,
        tokenHint: typeof d.tokenHint === 'string' ? d.tokenHint : undefined,
        connectionType: d.connectionType === 'token' ? 'token' : 'manual',
        status:
          d.status === 'disconnected'
            ? 'disconnected'
            : d.status === 'token_expiring'
            ? 'token_expiring'
            : 'connected',
        lastCheckedAt: (d.lastCheckedAt as Timestamp | null) ?? null,
        createdAt: (d.createdAt as Timestamp | null) ?? null,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    });
    accounts.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? 0;
      const tb = b.createdAt?.toMillis?.() ?? 0;
      return tb - ta;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, accountsPath);
  }

  let pages: FbPage[] = [];
  try {
    const q = query(
      collection(db, pagesPath),
      where('ownerId', '==', userId),
      limit(250)
    );
    const snap = await getDocs(q);
    pages = snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: String(d.id ?? docSnap.id),
        ownerId: String(d.ownerId ?? userId),
        accountId: String(d.accountId ?? ''),
        name: String(d.name ?? ''),
        handle: typeof d.handle === 'string' ? d.handle : undefined,
        fbPageId: typeof d.fbPageId === 'string' ? d.fbPageId : undefined,
        pictureUrl:
          typeof d.pictureUrl === 'string' && d.pictureUrl.startsWith('https://')
            ? d.pictureUrl
            : undefined,
        category: String(d.category ?? 'General'),
        status:
          d.status === 'restricted'
            ? 'restricted'
            : d.status === 'paused'
            ? 'paused'
            : 'active',
        tags: sanitizePageTags(d.tags),
        followers: typeof d.followers === 'number' ? d.followers : 0,
        reach30d: typeof d.reach30d === 'number' ? d.reach30d : 0,
        views30d: typeof d.views30d === 'number' ? d.views30d : 0,
        engagementRate: typeof d.engagementRate === 'number' ? d.engagementRate : 0,
        reelsCount: typeof d.reelsCount === 'number' ? d.reelsCount : 0,
        lastSyncedAt: (d.lastSyncedAt as Timestamp | null) ?? null,
        createdAt: (d.createdAt as Timestamp | null) ?? null,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    });
    pages.sort((a, b) => b.followers - a.followers);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, pagesPath);
  }

  return { accounts, pages };
}

export async function linkFbAccount(
  userId: string,
  input: {
    name: string;
    fbUserId?: string;
    contact?: string;
  }
): Promise<string> {
  const id = makeDocId('acc');
  const path = `users/${userId}/fbAccounts/${id}`;
  const payload: Record<string, unknown> = {
    id,
    ownerId: userId,
    name: input.name.trim().slice(0, 120),
    connectionType: 'manual',
    status: 'connected',
    lastCheckedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (input.fbUserId?.trim()) {
    payload.fbUserId = input.fbUserId.trim().slice(0, 120);
  }
  if (input.contact?.trim()) {
    payload.contact = input.contact.trim().slice(0, 200);
  }

  try {
    await setDoc(doc(db, path), payload);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateFbAccountStatus(
  userId: string,
  accountId: string,
  status: FbAccountStatus
): Promise<void> {
  const path = `users/${userId}/fbAccounts/${accountId}`;
  try {
    await updateDoc(doc(db, path), {
      status,
      lastCheckedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function unlinkFbAccountCascade(
  userId: string,
  accountId: string,
  childPageIds: string[]
): Promise<void> {
  const path = `users/${userId}/fbAccounts/${accountId}`;
  const batch = writeBatch(db);
  batch.delete(doc(db, path));
  batch.delete(doc(db, `users/${userId}/fbTokens/${accountId}`));
  childPageIds.forEach((pageId) => {
    batch.delete(doc(db, `users/${userId}/fbPages/${pageId}`));
  });
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function addFbPage(
  userId: string,
  input: {
    accountId: string;
    name: string;
    handle?: string;
    fbPageId?: string;
    category: string;
    status: FbPageStatus;
    followers: number;
    reach30d: number;
    views30d: number;
    engagementRate: number;
    reelsCount: number;
  }
): Promise<string> {
  const id = makeDocId('pg');
  const path = `users/${userId}/fbPages/${id}`;
  const payload: Record<string, unknown> = {
    id,
    ownerId: userId,
    accountId: input.accountId,
    name: input.name.trim().slice(0, 120),
    category: input.category.trim().slice(0, 60) || 'General',
    status: input.status,
    followers: Math.max(0, Math.round(input.followers)),
    reach30d: Math.max(0, Math.round(input.reach30d)),
    views30d: Math.max(0, Math.round(input.views30d)),
    engagementRate: Math.max(0, Math.min(100, Number(input.engagementRate.toFixed(2)))),
    reelsCount: Math.max(0, Math.round(input.reelsCount)),
    lastSyncedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (input.handle?.trim()) {
    payload.handle = input.handle.trim().slice(0, 120);
  }
  if (input.fbPageId?.trim()) {
    payload.fbPageId = input.fbPageId.trim().slice(0, 120);
  }

  try {
    await setDoc(doc(db, path), payload);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateFbPage(
  userId: string,
  pageId: string,
  input: {
    status: FbPageStatus;
    followers: number;
    reach30d: number;
    views30d: number;
    engagementRate: number;
    reelsCount: number;
  }
): Promise<void> {
  const path = `users/${userId}/fbPages/${pageId}`;
  try {
    await updateDoc(doc(db, path), {
      status: input.status,
      followers: Math.max(0, Math.round(input.followers)),
      reach30d: Math.max(0, Math.round(input.reach30d)),
      views30d: Math.max(0, Math.round(input.views30d)),
      engagementRate: Math.max(0, Math.min(100, Number(input.engagementRate.toFixed(2)))),
      reelsCount: Math.max(0, Math.round(input.reelsCount)),
      lastSyncedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateFbPageTags(
  userId: string,
  pageId: string,
  tags: string[]
): Promise<string[]> {
  const clean = sanitizePageTags(tags);
  const path = `users/${userId}/fbPages/${pageId}`;
  try {
    await updateDoc(doc(db, path), {
      tags: clean,
      updatedAt: serverTimestamp(),
    });
    return clean;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function bulkUpdateFbPageTags(params: {
  userId: string;
  pageIds: string[];
  currentTagsById: Map<string, string[]>;
  addTag?: string;
  removeTag?: string;
}): Promise<Map<string, string[]>> {
  const { userId, pageIds, currentTagsById, addTag, removeTag } = params;
  const updatedMap = new Map<string, string[]>();
  const addClean = addTag ? addTag.replace(/\s+/g, ' ').trim().slice(0, MAX_PAGE_TAG_LEN) : '';
  const removeLower = removeTag ? removeTag.trim().toLowerCase() : '';

  const ops: { pageId: string; nextTags: string[] }[] = [];
  for (const pageId of pageIds) {
    const existing = currentTagsById.get(pageId) ?? [];
    let next = existing;
    if (addClean) {
      next = sanitizePageTags([...next, addClean]);
    }
    if (removeLower) {
      next = next.filter((t) => t.toLowerCase() !== removeLower);
    }
    updatedMap.set(pageId, next);
    ops.push({ pageId, nextTags: next });
  }

  for (let i = 0; i < ops.length; i += 400) {
    const chunk = ops.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const op of chunk) {
      batch.update(doc(db, `users/${userId}/fbPages/${op.pageId}`), {
        tags: op.nextTags,
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/fbPages`);
    }
  }

  return updatedMap;
}

export async function removeFbPage(userId: string, pageId: string): Promise<void> {
  const path = `users/${userId}/fbPages/${pageId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export type ReelPostStatus = 'published' | 'scheduled' | 'draft' | 'failed';

export interface ReelPost {
  id: string;
  ownerId: string;
  accountId: string;
  pageDocId: string;
  fbPageId: string;
  pageName: string;
  videoId?: string;
  caption?: string;
  fileName?: string;
  permalinkUrl?: string;
  scheduledPublishTime?: number;
  status: ReelPostStatus;
  errorMessage?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

async function getFreshFirebaseIdToken(): Promise<string> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in again before uploading a Reel.');
  }
  return currentUser.getIdToken();
}

export interface ReadyMetaAccount {
  fbUserId: string;
  tokenHint: string;
}

export async function fetchReadyMetaAccounts(): Promise<ReadyMetaAccount[]> {
  try {
    const idToken = await getFreshFirebaseIdToken();
    const res = await fetch('/api/meta/accounts/ready', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as { accounts?: ReadyMetaAccount[] };
    return Array.isArray(payload.accounts) ? payload.accounts : [];
  } catch {
    return [];
  }
}

export async function forgetMetaAccountToken(fbUserId?: string): Promise<void> {
  if (!fbUserId || !/^\d{5,32}$/.test(fbUserId.trim())) return;
  try {
    const idToken = await getFreshFirebaseIdToken();
    await fetch('/api/meta/accounts/forget', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ fbUserId: fbUserId.trim() }),
    });
  } catch {
    // Best-effort cleanup
  }
}

export async function startMetaReelUpload(params: {
  pageId: string;
  fbUserId?: string;
  sealedToken?: string;
  accessToken?: string;
}): Promise<{
  sessionId: string;
  sealedSession?: string;
  videoId: string;
  pageName: string;
  sealedToken?: string | null;
  tokenHint?: string | null;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const body: Record<string, string> = {
    pageId: params.pageId.trim(),
  };
  if (params.fbUserId?.trim()) {
    body.fbUserId = params.fbUserId.trim();
  }
  if (params.sealedToken?.trim()) {
    body.sealedToken = params.sealedToken.trim();
  }
  if (params.accessToken?.trim()) {
    body.accessToken = params.accessToken.trim();
  }

  const res = await fetch('/api/meta/reels/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(body),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Failed to start Reel upload session (status ${res.status}).`;
    const isTokenIssue =
      typeof payload === 'object' && payload !== null && 'tokenIssue' in payload
        ? Boolean((payload as { tokenIssue: unknown }).tokenIssue)
        : res.status === 401;
    throw new MetaTokenError(errMsg, isTokenIssue, res.status);
  }

  return payload as {
    sessionId: string;
    sealedSession?: string;
    videoId: string;
    pageName: string;
    sealedToken?: string | null;
    tokenHint?: string | null;
  };
}

export const REEL_CHUNK_BYTES = Math.floor(3.5 * 1024 * 1024); // 3.5 MB per chunk (safely under Vercel's 4.5 MB limit)

export interface ReelUploadProgress {
  loaded: number;
  total: number;
  percent: number;
  chunkIndex: number;
  chunkCount: number;
}

export async function uploadMetaReelBinary(params: {
  sessionId: string;
  sealedSession?: string;
  file: File;
  onProgress?: (progress: ReelUploadProgress) => void;
}): Promise<{ ok: true; videoId: string; sealedSession?: string }> {
  const totalBytes = params.file.size;
  const chunkCount = Math.max(1, Math.ceil(totalBytes / REEL_CHUNK_BYTES));
  let activeSealedSession = params.sealedSession;
  let lastVideoId = '';

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
    const offset = chunkIndex * REEL_CHUNK_BYTES;
    const end = Math.min(totalBytes, offset + REEL_CHUNK_BYTES);
    const chunk = params.file.slice(offset, end);

    params.onProgress?.({
      loaded: offset,
      total: totalBytes,
      percent: totalBytes > 0 ? Math.min(99, Math.round((offset / totalBytes) * 100)) : 0,
      chunkIndex: chunkIndex + 1,
      chunkCount,
    });

    let chunkDone = false;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < 3 && !chunkDone; attempt++) {
      try {
        const idToken = await getFreshFirebaseIdToken();
        const headers: Record<string, string> = {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${idToken}`,
          'x-upload-offset': String(offset),
          'x-file-size': String(totalBytes),
        };
        if (activeSealedSession) {
          headers['x-reel-session'] = activeSealedSession;
        }

        const res = await fetch(
          `/api/meta/reels/upload?sessionId=${encodeURIComponent(params.sessionId)}`,
          {
            method: 'POST',
            headers,
            body: chunk,
          }
        );

        let payload: unknown = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }

        if (!res.ok) {
          const errMsg =
            typeof payload === 'object' && payload !== null && 'error' in payload
              ? String((payload as { error: unknown }).error)
              : `Failed to upload video chunk ${chunkIndex + 1}/${chunkCount} (status ${res.status}).`;
          const retryable = res.status >= 500 || res.status === 429;
          if (!retryable || attempt === 2) {
            throw new Error(errMsg);
          }
          lastError = new Error(errMsg);
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }

        const data = payload as {
          ok: true;
          videoId: string;
          sealedSession?: string;
        };
        lastVideoId = data.videoId;
        if (data.sealedSession) {
          activeSealedSession = data.sealedSession;
        }
        chunkDone = true;
      } catch (err) {
        lastError =
          err instanceof Error
            ? err
            : new Error(`Failed to upload video chunk ${chunkIndex + 1}/${chunkCount}.`);
        const isNetworkError =
          err instanceof TypeError || /timed out|network/i.test(lastError.message);
        if (!isNetworkError || attempt === 2) {
          throw lastError;
        }
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }

    if (!chunkDone) {
      throw lastError ?? new Error('Video upload failed unexpectedly.');
    }

    params.onProgress?.({
      loaded: end,
      total: totalBytes,
      percent: totalBytes > 0 ? Math.round((end / totalBytes) * 100) : 100,
      chunkIndex: chunkIndex + 1,
      chunkCount,
    });
  }

  return { ok: true, videoId: lastVideoId, sealedSession: activeSealedSession };
}

export async function publishMetaReel(params: {
  sessionId: string;
  sealedSession?: string;
  description: string;
  videoState: 'PUBLISHED' | 'DRAFT';
}): Promise<{
  ok: true;
  videoId: string;
  pageId: string;
  pageName: string;
  videoState: 'PUBLISHED' | 'DRAFT';
  permalinkUrl: string | null;
  success: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const body: Record<string, string> = {
    sessionId: params.sessionId,
    description: params.description.trim().slice(0, 2200),
    videoState: params.videoState,
  };
  if (params.sealedSession) {
    body.sealedSession = params.sealedSession;
  }

  const res = await fetch('/api/meta/reels/publish', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(body),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Failed to publish Reel (status ${res.status}).`;
    throw new Error(errMsg);
  }

  return payload as {
    ok: true;
    videoId: string;
    pageId: string;
    pageName: string;
    videoState: 'PUBLISHED' | 'DRAFT';
    permalinkUrl: string | null;
    success: boolean;
  };
}

export async function cancelMetaReelUpload(sessionId: string): Promise<void> {
  try {
    const idToken = await getFreshFirebaseIdToken();
    await fetch('/api/meta/reels/cancel', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ sessionId }),
    });
  } catch {
    // Best-effort cleanup; server also sweeps expired sessions automatically
  }
}

export interface R2StatusInfo {
  configured: boolean;
  missing: string[];
  maxFileBytes: number;
  publicDomain: boolean;
}

export async function fetchR2Status(): Promise<R2StatusInfo | null> {
  try {
    const idToken = await getFreshFirebaseIdToken();
    const res = await fetch('/api/r2/status', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as R2StatusInfo;
  } catch {
    return null;
  }
}

export async function uploadVideoToR2(params: {
  file: File;
  onProgress?: (progress: { loaded: number; total: number; percent: number }) => void;
}): Promise<{ objectKey: string }> {
  const idToken = await getFreshFirebaseIdToken();
  const contentType = params.file.type?.startsWith('video/')
    ? params.file.type
    : 'video/mp4';

  const presignRes = await fetch('/api/r2/presign', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      fileName: params.file.name,
      contentType,
      fileSize: params.file.size,
    }),
  });

  let presignPayload: unknown = null;
  try {
    presignPayload = await presignRes.json();
  } catch {
    presignPayload = null;
  }

  if (!presignRes.ok) {
    const errMsg =
      typeof presignPayload === 'object' &&
      presignPayload !== null &&
      'error' in presignPayload
        ? String((presignPayload as { error: unknown }).error)
        : `Could not prepare Cloudflare R2 upload (status ${presignRes.status}).`;
    throw new Error(errMsg);
  }

  const { objectKey, uploadUrl, contentType: signedContentType } = presignPayload as {
    objectKey: string;
    uploadUrl: string;
    contentType: string;
  };

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', signedContentType || contentType);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        params.onProgress?.({
          loaded: evt.loaded,
          total: evt.total,
          percent: Math.min(100, Math.round((evt.loaded / evt.total) * 100)),
        });
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        params.onProgress?.({
          loaded: params.file.size,
          total: params.file.size,
          percent: 100,
        });
        resolve();
      } else {
        reject(
          new Error(
            `Cloudflare R2 upload failed (status ${xhr.status}). Check your R2 bucket CORS policy allows PUT from this domain.`
          )
        );
      }
    };

    xhr.onerror = () => {
      reject(
        new Error(
          'Could not connect to Cloudflare R2 from the browser. Verify CORS is enabled on your R2 bucket for PUT requests.'
        )
      );
    };

    xhr.ontimeout = () => {
      reject(new Error('Cloudflare R2 upload timed out. Please try again.'));
    };

    xhr.send(params.file);
  });

  return { objectKey };
}

export async function deleteR2Object(objectKey: string): Promise<void> {
  try {
    const idToken = await getFreshFirebaseIdToken();
    await fetch('/api/r2/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ objectKey }),
    });
  } catch {
    // Best-effort cleanup
  }
}

export async function publishReelFromR2Url(params: {
  pageId: string;
  fbUserId?: string;
  sealedToken?: string;
  accessToken?: string;
  objectKey: string;
  description: string;
  videoState: 'PUBLISHED' | 'DRAFT' | 'SCHEDULED';
  scheduledPublishTime?: number;
}): Promise<{
  ok: true;
  videoId: string;
  pageId: string;
  pageName: string;
  videoState: 'PUBLISHED' | 'DRAFT' | 'SCHEDULED';
  scheduledPublishTime?: number | null;
  scheduledAdjustedFrom?: number | null;
  objectKey: string;
  permalinkUrl: string | null;
  sealedToken?: string | null;
  tokenHint?: string | null;
  success: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const body: Record<string, string | number> = {
    pageId: params.pageId.trim(),
    objectKey: params.objectKey,
    description: params.description.trim().slice(0, 2200),
    videoState: params.videoState,
  };
  if (params.videoState === 'SCHEDULED' && params.scheduledPublishTime) {
    body.scheduledPublishTime = params.scheduledPublishTime;
  }
  if (params.fbUserId?.trim()) body.fbUserId = params.fbUserId.trim();
  if (params.sealedToken?.trim()) body.sealedToken = params.sealedToken.trim();
  if (params.accessToken?.trim()) body.accessToken = params.accessToken.trim();

  const res = await fetch('/api/meta/reels/publish-url', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(body),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Failed to publish Reel from Cloudflare R2 (status ${res.status}).`;
    const isTokenIssue =
      typeof payload === 'object' && payload !== null && 'tokenIssue' in payload
        ? Boolean((payload as { tokenIssue: unknown }).tokenIssue)
        : res.status === 401;
    throw new MetaTokenError(errMsg, isTokenIssue, res.status);
  }

  return payload as {
    ok: true;
    videoId: string;
    pageId: string;
    pageName: string;
    videoState: 'PUBLISHED' | 'DRAFT' | 'SCHEDULED';
    scheduledPublishTime?: number | null;
    scheduledAdjustedFrom?: number | null;
    objectKey: string;
    permalinkUrl: string | null;
    sealedToken?: string | null;
    tokenHint?: string | null;
    success: boolean;
  };
}

export async function fetchReelPosts(userId: string): Promise<ReelPost[]> {
  const path = `users/${userId}/reelPosts`;
  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', userId),
      limit(30)
    );
    const snap = await getDocs(q);
    const posts: ReelPost[] = snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: String(d.id ?? docSnap.id),
        ownerId: String(d.ownerId ?? userId),
        accountId: String(d.accountId ?? ''),
        pageDocId: String(d.pageDocId ?? ''),
        fbPageId: String(d.fbPageId ?? ''),
        pageName: String(d.pageName ?? ''),
        videoId: typeof d.videoId === 'string' ? d.videoId : undefined,
        caption: typeof d.caption === 'string' ? d.caption : undefined,
        fileName: typeof d.fileName === 'string' ? d.fileName : undefined,
        permalinkUrl:
          typeof d.permalinkUrl === 'string' && d.permalinkUrl.startsWith('https://')
            ? d.permalinkUrl
            : undefined,
        scheduledPublishTime:
          typeof d.scheduledPublishTime === 'number' &&
          Number.isInteger(d.scheduledPublishTime) &&
          d.scheduledPublishTime > 0 &&
          d.scheduledPublishTime <= 4102444800
            ? d.scheduledPublishTime
            : undefined,
        status:
          d.status === 'draft'
            ? 'draft'
            : d.status === 'scheduled'
            ? 'scheduled'
            : d.status === 'failed'
            ? 'failed'
            : 'published',
        errorMessage: typeof d.errorMessage === 'string' ? d.errorMessage : undefined,
        createdAt: (d.createdAt as Timestamp | null) ?? null,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    });
    posts.sort((a, b) => {
      const ta = a.status === 'scheduled' && a.scheduledPublishTime
        ? a.scheduledPublishTime * 1000
        : a.createdAt?.toMillis?.() ?? 0;
      const tb = b.status === 'scheduled' && b.scheduledPublishTime
        ? b.scheduledPublishTime * 1000
        : b.createdAt?.toMillis?.() ?? 0;
      return tb - ta;
    });
    return posts;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function recordReelPost(
  userId: string,
  input: {
    accountId: string;
    pageDocId: string;
    fbPageId: string;
    pageName: string;
    videoId?: string;
    caption?: string;
    fileName?: string;
    permalinkUrl?: string | null;
    scheduledPublishTime?: number | null;
    status: ReelPostStatus;
    errorMessage?: string;
  }
): Promise<string> {
  const id = makeDocId('reel');
  const path = `users/${userId}/reelPosts/${id}`;
  const payload: Record<string, unknown> = {
    id,
    ownerId: userId,
    accountId: input.accountId,
    pageDocId: input.pageDocId,
    fbPageId: input.fbPageId.trim().slice(0, 120),
    pageName: input.pageName.trim().slice(0, 120),
    status: input.status,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (input.videoId?.trim()) payload.videoId = input.videoId.trim().slice(0, 120);
  if (input.caption?.trim()) payload.caption = input.caption.trim().slice(0, 2200);
  if (input.fileName?.trim()) payload.fileName = input.fileName.trim().slice(0, 200);
  if (
    input.permalinkUrl &&
    input.permalinkUrl.trim().startsWith('https://')
  ) {
    payload.permalinkUrl = input.permalinkUrl.trim().slice(0, 500);
  }
  if (typeof input.scheduledPublishTime === 'number' && Number.isFinite(input.scheduledPublishTime)) {
    const sec = Math.floor(input.scheduledPublishTime);
    if (sec > 0 && sec <= 4102444800) {
      payload.scheduledPublishTime = sec;
    }
  }
  if (input.errorMessage?.trim()) {
    payload.errorMessage = input.errorMessage.trim().slice(0, 400);
  }

  try {
    await setDoc(doc(db, path), payload);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateReelPostStatus(
  userId: string,
  postId: string,
  update: {
    status: 'scheduled' | 'published';
    permalinkUrl?: string | null;
    scheduledPublishTime?: number | null;
  }
): Promise<void> {
  const path = `users/${userId}/reelPosts/${postId}`;
  const payload: Record<string, unknown> = {
    status: update.status,
    updatedAt: serverTimestamp(),
  };
  if (
    update.permalinkUrl &&
    update.permalinkUrl.trim().startsWith('https://')
  ) {
    payload.permalinkUrl = update.permalinkUrl.trim().slice(0, 500);
  }
  if (typeof update.scheduledPublishTime === 'number' && Number.isFinite(update.scheduledPublishTime)) {
    const sec = Math.floor(update.scheduledPublishTime);
    if (sec > 0 && sec <= 4102444800) {
      payload.scheduledPublishTime = sec;
    }
  }
  try {
    await updateDoc(doc(db, path), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export interface ScheduledReelStatusUpdate {
  postId: string;
  status: 'published' | 'scheduled';
  scheduledPublishTime?: number;
  permalinkUrl?: string;
}

export async function checkScheduledReelStatuses(params: {
  accounts: Array<{ fbUserId: string; sealedToken?: string }>;
  items: Array<{
    postId: string;
    videoId: string;
    fbPageId: string;
    fbUserId: string;
    scheduledPublishTime?: number;
  }>;
}): Promise<ScheduledReelStatusUpdate[]> {
  if (params.items.length === 0) return [];
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/reels/check-statuses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      accounts: params.accounts.filter((a) => a.fbUserId),
      items: params.items.slice(0, 25),
    }),
  });
  if (!res.ok) return [];
  try {
    const data = (await res.json()) as { updates?: ScheduledReelStatusUpdate[] };
    return Array.isArray(data.updates) ? data.updates : [];
  } catch {
    return [];
  }
}

export async function deleteReelPost(userId: string, postId: string): Promise<void> {
  const path = `users/${userId}/reelPosts/${postId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

const REEL_POST_KEEP_LIMIT = 50;
const REEL_POST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PRUNE_COOLDOWN_MS = 24 * 60 * 60 * 1000; // Run at most once per day per user

/**
 * Automatically deletes old Reel post history logs so Firestore storage stays clean and bounded.
 * Keeps the newest 50 entries and deletes anything beyond 50 or older than 30 days.
 * Throttled via localStorage to run at most once every 24 hours per user.
 */
export async function pruneOldReelPosts(userId: string): Promise<number> {
  const stampKey = `f10_prune_posts_${userId}`;
  try {
    const lastRunRaw = window.localStorage.getItem(stampKey);
    const lastRun = lastRunRaw ? Number(lastRunRaw) : 0;
    if (Number.isFinite(lastRun) && Date.now() - lastRun < PRUNE_COOLDOWN_MS) {
      return 0;
    }
    window.localStorage.setItem(stampKey, String(Date.now()));
  } catch {
    // Proceed cleanly even if localStorage is blocked
  }

  const path = `users/${userId}/reelPosts`;
  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', userId),
      limit(150)
    );
    const snap = await getDocs(q);
    if (snap.empty) return 0;

    const cutoff = Date.now() - REEL_POST_MAX_AGE_MS;
    const rows = snap.docs.map((docSnap) => {
      const ts = docSnap.data().createdAt as Timestamp | null | undefined;
      const ms = ts && typeof ts.toMillis === 'function' ? ts.toMillis() : Date.now();
      return { id: docSnap.id, ms };
    });

    rows.sort((a, b) => b.ms - a.ms);

    const toDelete = rows.filter(
      (row, idx) => idx >= REEL_POST_KEEP_LIMIT || row.ms < cutoff
    );

    if (toDelete.length === 0) return 0;

    for (let i = 0; i < toDelete.length; i += 400) {
      const batch = writeBatch(db);
      for (const row of toDelete.slice(i, i + 400)) {
        batch.delete(doc(db, `${path}/${row.id}`));
      }
      await batch.commit();
    }
    return toDelete.length;
  } catch {
    return 0;
  }
}

export type MetaPagePostType = 'reel' | 'video' | 'post';
export type MetaPagePostRestrictionStatus =
  | 'none'
  | 'restricted'
  | 'copyright'
  | 'hidden'
  | 'draft'
  | 'processing'
  | 'error';

export type MetaPagePostsFilter = 'all' | 'reels' | 'posts';

export interface MetaPagePostItem {
  id: string;
  type: MetaPagePostType;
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
  restrictionStatus: MetaPagePostRestrictionStatus;
  restrictions: string[];
}

export interface MetaPagePostsResponse {
  ok: boolean;
  pageId: string;
  pageName: string;
  items: MetaPagePostItem[];
  nextReelsCursor: string | null;
  nextPostsCursor: string | null;
  hasMore: boolean;
  warnings: string[];
}

const PAGE_POSTS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const pagePostsCache = new Map<string, { savedAt: number; data: MetaPagePostsResponse }>();

export function clearMetaPagePostsCache(fbPageId?: string): void {
  if (!fbPageId) {
    pagePostsCache.clear();
    return;
  }
  const prefix = `${fbPageId}:`;
  for (const key of Array.from(pagePostsCache.keys())) {
    if (key.startsWith(prefix)) pagePostsCache.delete(key);
  }
}

export async function fetchMetaPagePosts(params: {
  fbUserId: string;
  fbPageId: string;
  sealedToken?: string;
  filter?: MetaPagePostsFilter;
  limit?: number;
  reelsCursor?: string | null;
  postsCursor?: string | null;
  reelsDone?: boolean;
  postsDone?: boolean;
  forceRefresh?: boolean;
}): Promise<MetaPagePostsResponse> {
  const filter = params.filter ?? 'all';
  const isInitialPage = !params.reelsCursor && !params.postsCursor && !params.reelsDone && !params.postsDone;
  const cacheKey = `${params.fbPageId}:${filter}`;

  if (isInitialPage && !params.forceRefresh) {
    const cached = pagePostsCache.get(cacheKey);
    if (cached && Date.now() - cached.savedAt < PAGE_POSTS_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/page-posts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fbUserId: params.fbUserId,
      fbPageId: params.fbPageId,
      sealedToken: params.sealedToken,
      filter,
      limit: params.limit ?? 25,
      ...(params.reelsCursor ? { reelsCursor: params.reelsCursor } : {}),
      ...(params.postsCursor ? { postsCursor: params.postsCursor } : {}),
      ...(params.reelsDone ? { reelsDone: true } : {}),
      ...(params.postsDone ? { postsDone: true } : {}),
    }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errBody = payload as { error?: string; tokenIssue?: boolean } | null;
    const message =
      errBody?.error || `Could not load Page posts (HTTP ${res.status}).`;
    if (errBody?.tokenIssue) {
      throw new MetaTokenError(message, true);
    }
    throw new Error(message);
  }

  const data = payload as MetaPagePostsResponse;
  if (isInitialPage && data && Array.isArray(data.items)) {
    // Keep cache bounded to 25 entries
    if (pagePostsCache.size >= 25) {
      const oldestKey = pagePostsCache.keys().next().value;
      if (oldestKey) pagePostsCache.delete(oldestKey);
    }
    pagePostsCache.set(cacheKey, { savedAt: Date.now(), data });
  }
  return data;
}

export interface R2PresignImageResponse {
  objectKey: string;
  uploadUrl: string;
  contentType: string;
  expiresIn: number;
}

export async function presignR2ImageUpload(file: File): Promise<R2PresignImageResponse> {
  const idToken = await getFreshFirebaseIdToken();
  const rawType = file.type.trim().toLowerCase();
  const contentType =
    rawType === 'image/png'
      ? 'image/png'
      : rawType === 'image/webp'
      ? 'image/webp'
      : 'image/jpeg';

  const res = await fetch('/api/r2/presign', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      kind: 'image',
      fileName: file.name,
      contentType,
      fileSize: file.size,
    }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errBody = payload as { error?: string } | null;
    throw new Error(
      errBody?.error || `Could not prepare image upload (HTTP ${res.status}).`
    );
  }

  return payload as R2PresignImageResponse;
}

export interface ScheduleMetaPhotoResponse {
  ok: boolean;
  photoId: string | null;
  postId: string | null;
  pageId: string;
  pageName: string;
  scheduledPublishTime: number;
}

export async function scheduleMetaPhoto(params: {
  fbUserId: string;
  pageId: string;
  sealedToken?: string;
  objectKey: string;
  message?: string;
  scheduledPublishTime: number;
}): Promise<ScheduleMetaPhotoResponse> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/photos/schedule', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fbUserId: params.fbUserId,
      pageId: params.pageId,
      sealedToken: params.sealedToken,
      objectKey: params.objectKey,
      message: params.message ?? '',
      scheduledPublishTime: params.scheduledPublishTime,
    }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errBody = payload as { error?: string; tokenIssue?: boolean } | null;
    const message =
      errBody?.error || `Could not schedule photo post (HTTP ${res.status}).`;
    if (errBody?.tokenIssue) {
      throw new MetaTokenError(message, true);
    }
    throw new Error(message);
  }

  return payload as ScheduleMetaPhotoResponse;
}

export type PhotoQueueItemStatus = 'pending' | 'scheduled' | 'error';
export type PhotoQueueJobStatus =
  | 'queued'
  | 'processing'
  | 'rate_limited'
  | 'needs_token'
  | 'completed'
  | 'completed_with_errors';

export interface PhotoQueueJobItem {
  id: string;
  fileName: string;
  message: string;
  scheduledPublishTime: number;
  adjustedFrom: number | null;
  status: PhotoQueueItemStatus;
  attempts: number;
  postId: string | null;
  photoId: string | null;
  error: string | null;
  completedAt: number | null;
}

export interface PhotoQueueJob {
  jobId: string;
  pageId: string;
  pageName: string;
  status: PhotoQueueJobStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  nextAttemptAt: number;
  processingUntil?: number;
  rateLimitMessage: string | null;
  totalCount: number;
  scheduledCount: number;
  pendingCount: number;
  errorCount: number;
  items: PhotoQueueJobItem[];
}

export async function enqueuePhotoScheduleJob(params: {
  fbUserId: string;
  pageId: string;
  pageName: string;
  sealedToken?: string;
  items: Array<{
    objectKey: string;
    fileName: string;
    message?: string;
    scheduledPublishTime: number;
  }>;
}): Promise<{
  job: PhotoQueueJob;
  cronConfigured: boolean;
  persistentKeyConfigured: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/photos/enqueue', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fbUserId: params.fbUserId,
      pageId: params.pageId,
      pageName: params.pageName,
      sealedToken: params.sealedToken,
      items: params.items.map((it) => ({
        objectKey: it.objectKey,
        fileName: it.fileName,
        message: it.message ?? '',
        scheduledPublishTime: it.scheduledPublishTime,
      })),
    }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errBody = payload as { error?: string; tokenIssue?: boolean } | null;
    const msg =
      errBody?.error || `Could not queue image batch (HTTP ${res.status}).`;
    if (errBody?.tokenIssue) {
      throw new MetaTokenError(msg, true);
    }
    throw new Error(msg);
  }

  const ok = payload as {
    job: PhotoQueueJob;
    cronConfigured?: boolean;
    persistentKeyConfigured?: boolean;
  };
  return {
    job: ok.job,
    cronConfigured: Boolean(ok.cronConfigured),
    persistentKeyConfigured: Boolean(ok.persistentKeyConfigured),
  };
}

export async function fetchPhotoScheduleJobs(): Promise<{
  jobs: PhotoQueueJob[];
  cronConfigured: boolean;
  persistentKeyConfigured: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/photos/jobs', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not load background jobs (HTTP ${res.status}).`);
  }
  const data = payload as {
    jobs?: PhotoQueueJob[];
    cronConfigured?: boolean;
    persistentKeyConfigured?: boolean;
  };
  return {
    jobs: Array.isArray(data.jobs) ? data.jobs : [],
    cronConfigured: Boolean(data.cronConfigured),
    persistentKeyConfigured: Boolean(data.persistentKeyConfigured),
  };
}

export async function tickPhotoScheduleJob(
  jobId: string,
  refreshToken?: { fbUserId: string; sealedToken?: string },
  options?: { force?: boolean }
): Promise<{ job: PhotoQueueJob; processed: number; rateLimited: boolean }> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch(`/api/meta/photos/jobs/${encodeURIComponent(jobId)}/tick`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...(refreshToken ?? {}),
      ...(options?.force ? { force: true } : {}),
    }),
  });
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not advance background job (HTTP ${res.status}).`);
  }
  return payload as { job: PhotoQueueJob; processed: number; rateLimited: boolean };
}

export async function deletePhotoScheduleJob(jobId: string): Promise<void> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch(`/api/meta/photos/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  if (!res.ok) {
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not remove background job (HTTP ${res.status}).`);
  }
}

export type ReelQueueItemStatus = 'pending' | 'scheduled' | 'error';
export type ReelQueueJobStatus =
  | 'queued'
  | 'processing'
  | 'rate_limited'
  | 'needs_token'
  | 'completed'
  | 'completed_with_errors';

export interface ReelQueueJobItem {
  id: string;
  fileName: string;
  pageId: string;
  pageDocId: string;
  pageName: string;
  accountId: string;
  fbUserId: string;
  caption: string;
  scheduledPublishTime: number;
  adjustedFrom: number | null;
  status: ReelQueueItemStatus;
  attempts: number;
  videoId: string | null;
  permalinkUrl: string | null;
  error: string | null;
  lastAttemptAt: number | null;
  completedAt: number | null;
}

export interface ReelQueueJob {
  jobId: string;
  pageNames: string[];
  status: ReelQueueJobStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  nextAttemptAt: number;
  processingUntil?: number;
  rateLimitMessage: string | null;
  totalCount: number;
  scheduledCount: number;
  pendingCount: number;
  errorCount: number;
  storedVideoCount: number;
  items: ReelQueueJobItem[];
}

export async function enqueueReelScheduleJob(params: {
  accounts: Array<{ fbUserId: string; sealedToken: string }>;
  items: Array<{
    objectKey: string;
    fileName: string;
    pageId: string;
    pageDocId: string;
    pageName: string;
    accountId: string;
    fbUserId: string;
    caption: string;
    scheduledPublishTime: number;
  }>;
}): Promise<{
  job: ReelQueueJob;
  cronConfigured: boolean;
  persistentKeyConfigured: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/reels/enqueue', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errBody = payload as { error?: string; tokenIssue?: boolean } | null;
    const msg =
      errBody?.error || `Could not queue Reel schedule batch (HTTP ${res.status}).`;
    if (errBody?.tokenIssue) {
      throw new MetaTokenError(msg, true);
    }
    throw new Error(msg);
  }

  const ok = payload as {
    job: ReelQueueJob;
    cronConfigured?: boolean;
    persistentKeyConfigured?: boolean;
  };
  return {
    job: ok.job,
    cronConfigured: Boolean(ok.cronConfigured),
    persistentKeyConfigured: Boolean(ok.persistentKeyConfigured),
  };
}

export async function fetchReelScheduleJobs(): Promise<{
  jobs: ReelQueueJob[];
  cronConfigured: boolean;
  persistentKeyConfigured: boolean;
}> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch('/api/meta/reels/jobs', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not load background Reel queue (HTTP ${res.status}).`);
  }
  const data = payload as {
    jobs?: ReelQueueJob[];
    cronConfigured?: boolean;
    persistentKeyConfigured?: boolean;
  };
  return {
    jobs: Array.isArray(data.jobs) ? data.jobs : [],
    cronConfigured: Boolean(data.cronConfigured),
    persistentKeyConfigured: Boolean(data.persistentKeyConfigured),
  };
}

export async function tickReelScheduleJob(
  jobId: string,
  accounts?: Array<{ fbUserId: string; sealedToken: string }>,
  options?: { force?: boolean }
): Promise<{ job: ReelQueueJob; processed: number; rateLimited: boolean }> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch(`/api/meta/reels/jobs/${encodeURIComponent(jobId)}/tick`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...(accounts && accounts.length > 0 ? { accounts } : {}),
      ...(options?.force ? { force: true } : {}),
    }),
  });
  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not advance Reel queue job (HTTP ${res.status}).`);
  }
  return payload as { job: ReelQueueJob; processed: number; rateLimited: boolean };
}

export async function deleteReelScheduleJob(jobId: string): Promise<void> {
  const idToken = await getFreshFirebaseIdToken();
  const res = await fetch(`/api/meta/reels/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  if (!res.ok) {
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    const errBody = payload as { error?: string } | null;
    throw new Error(errBody?.error || `Could not cancel Reel queue job (HTTP ${res.status}).`);
  }
}
