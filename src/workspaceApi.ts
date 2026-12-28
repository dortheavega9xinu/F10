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
  category: string;
  status: FbPageStatus;
  followers: number;
  reach30d: number;
  views30d: number;
  engagementRate: number;
  reelsCount: number;
  lastSyncedAt: Timestamp | null;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface SyncedMetaPage {
  fbPageId: string;
  name: string;
  handle: string;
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
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Could not verify Facebook token (status ${res.status}).`;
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
    const errMsg =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Could not sync Facebook account (status ${res.status}).`;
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
        category: String(d.category ?? 'General'),
        status:
          d.status === 'restricted'
            ? 'restricted'
            : d.status === 'paused'
            ? 'paused'
            : 'active',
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

export async function removeFbPage(userId: string, pageId: string): Promise<void> {
  const path = `users/${userId}/fbPages/${pageId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export type ReelPostStatus = 'published' | 'draft' | 'failed';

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
    videoId: string;
    pageName: string;
    sealedToken?: string | null;
    tokenHint?: string | null;
  };
}

export async function uploadMetaReelBinary(params: {
  sessionId: string;
  file: File;
}): Promise<{ ok: true; videoId: string }> {
  const idToken = await getFreshFirebaseIdToken();
  const contentType = params.file.type?.startsWith('video/')
    ? params.file.type
    : 'application/octet-stream';

  const res = await fetch(
    `/api/meta/reels/upload?sessionId=${encodeURIComponent(params.sessionId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        Authorization: `Bearer ${idToken}`,
      },
      body: params.file,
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
        : `Failed to upload video file (status ${res.status}).`;
    throw new Error(errMsg);
  }

  return payload as { ok: true; videoId: string };
}

export async function publishMetaReel(params: {
  sessionId: string;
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
  const res = await fetch('/api/meta/reels/publish', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      sessionId: params.sessionId,
      description: params.description.trim().slice(0, 2200),
      videoState: params.videoState,
    }),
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
        status:
          d.status === 'draft'
            ? 'draft'
            : d.status === 'failed'
            ? 'failed'
            : 'published',
        errorMessage: typeof d.errorMessage === 'string' ? d.errorMessage : undefined,
        createdAt: (d.createdAt as Timestamp | null) ?? null,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    });
    posts.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? 0;
      const tb = b.createdAt?.toMillis?.() ?? 0;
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

export async function deleteReelPost(userId: string, postId: string): Promise<void> {
  const path = `users/${userId}/reelPosts/${postId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

