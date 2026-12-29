import { Timestamp } from 'firebase/firestore';
import type { FbAccount, FbPage } from './workspaceApi';

const CACHE_KEY_PREFIX = 'f10_ws_cache_v1_';
const ANY_CACHE_PREFIX = 'f10_ws_cache_';
export const WORKSPACE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (freshness window)
export const WORKSPACE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours (auto-cleanup window)

interface SerializedFbAccount {
  id: string;
  ownerId: string;
  name: string;
  fbUserId?: string;
  contact?: string;
  tokenHint?: string;
  connectionType?: 'token' | 'manual';
  status: FbAccount['status'];
  lastCheckedAtMs: number | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
}

interface SerializedFbPage {
  id: string;
  ownerId: string;
  accountId: string;
  name: string;
  handle?: string;
  fbPageId?: string;
  pictureUrl?: string;
  category: string;
  status: FbPage['status'];
  tags: string[];
  followers: number;
  reach30d: number;
  views30d: number;
  engagementRate: number;
  reelsCount: number;
  lastSyncedAtMs: number | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
}

interface StoredWorkspacePayload {
  v: 1;
  cachedAt: number;
  accounts: SerializedFbAccount[];
  pages: SerializedFbPage[];
  readyTokenHints: [string, string][];
}

export interface WorkspaceCacheSnapshot {
  cachedAt: number;
  accounts: FbAccount[];
  pages: FbPage[];
  readyTokenHints: Map<string, string>;
}

function toMs(ts: Timestamp | null | undefined): number | null {
  try {
    return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null;
  } catch {
    return null;
  }
}

function fromMs(ms: number | null | undefined): Timestamp | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try {
    return Timestamp.fromMillis(ms);
  } catch {
    return null;
  }
}

function getKey(userId: string): string {
  return `${CACHE_KEY_PREFIX}${userId}`;
}

function serializeAccount(acc: FbAccount): SerializedFbAccount {
  return {
    id: acc.id,
    ownerId: acc.ownerId,
    name: acc.name,
    fbUserId: acc.fbUserId,
    contact: acc.contact,
    tokenHint: acc.tokenHint,
    connectionType: acc.connectionType,
    status: acc.status,
    lastCheckedAtMs: toMs(acc.lastCheckedAt),
    createdAtMs: toMs(acc.createdAt),
    updatedAtMs: toMs(acc.updatedAt),
  };
}

function deserializeAccount(raw: SerializedFbAccount): FbAccount {
  return {
    id: raw.id,
    ownerId: raw.ownerId,
    name: raw.name,
    fbUserId: raw.fbUserId,
    contact: raw.contact,
    tokenHint: raw.tokenHint,
    connectionType: raw.connectionType,
    status: raw.status,
    lastCheckedAt: fromMs(raw.lastCheckedAtMs),
    createdAt: fromMs(raw.createdAtMs),
    updatedAt: fromMs(raw.updatedAtMs),
  };
}

function serializePage(pg: FbPage): SerializedFbPage {
  return {
    id: pg.id,
    ownerId: pg.ownerId,
    accountId: pg.accountId,
    name: pg.name,
    handle: pg.handle,
    fbPageId: pg.fbPageId,
    pictureUrl: pg.pictureUrl,
    category: pg.category,
    status: pg.status,
    tags: Array.isArray(pg.tags) ? pg.tags : [],
    followers: pg.followers,
    reach30d: pg.reach30d,
    views30d: pg.views30d,
    engagementRate: pg.engagementRate,
    reelsCount: pg.reelsCount,
    lastSyncedAtMs: toMs(pg.lastSyncedAt),
    createdAtMs: toMs(pg.createdAt),
    updatedAtMs: toMs(pg.updatedAt),
  };
}

function deserializePage(raw: SerializedFbPage): FbPage {
  return {
    id: raw.id,
    ownerId: raw.ownerId,
    accountId: raw.accountId,
    name: raw.name,
    handle: raw.handle,
    fbPageId: raw.fbPageId,
    pictureUrl:
      typeof raw.pictureUrl === 'string' && raw.pictureUrl.startsWith('https://')
        ? raw.pictureUrl
        : undefined,
    category: raw.category,
    status: raw.status,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    followers: typeof raw.followers === 'number' ? raw.followers : 0,
    reach30d: typeof raw.reach30d === 'number' ? raw.reach30d : 0,
    views30d: typeof raw.views30d === 'number' ? raw.views30d : 0,
    engagementRate: typeof raw.engagementRate === 'number' ? raw.engagementRate : 0,
    reelsCount: typeof raw.reelsCount === 'number' ? raw.reelsCount : 0,
    lastSyncedAt: fromMs(raw.lastSyncedAtMs),
    createdAt: fromMs(raw.createdAtMs),
    updatedAt: fromMs(raw.updatedAtMs),
  };
}

/**
 * Reads cached non-sensitive workspace metadata (accounts, pages, tags, pictureUrl, masked token hints).
 * Raw tokens and sealed ciphertexts are never stored in localStorage.
 */
export function readWorkspaceCache(userId: string): WorkspaceCacheSnapshot | null {
  try {
    const raw = window.localStorage.getItem(getKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredWorkspacePayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.cachedAt !== 'number' ||
      !Array.isArray(parsed.accounts) ||
      !Array.isArray(parsed.pages) ||
      Date.now() - parsed.cachedAt > WORKSPACE_CACHE_MAX_AGE_MS
    ) {
      window.localStorage.removeItem(getKey(userId));
      return null;
    }
    return {
      cachedAt: parsed.cachedAt,
      accounts: parsed.accounts.map(deserializeAccount),
      pages: parsed.pages.map(deserializePage),
      readyTokenHints: new Map(
        Array.isArray(parsed.readyTokenHints) ? parsed.readyTokenHints : []
      ),
    };
  } catch {
    return null;
  }
}

export function writeWorkspaceCache(
  userId: string,
  data: {
    accounts: FbAccount[];
    pages: FbPage[];
    readyTokenHints?: Map<string, string>;
    cachedAt?: number;
  }
): void {
  try {
    const payload: StoredWorkspacePayload = {
      v: 1,
      cachedAt: data.cachedAt ?? Date.now(),
      accounts: data.accounts.map(serializeAccount),
      pages: data.pages.map(serializePage),
      readyTokenHints: data.readyTokenHints
        ? Array.from(data.readyTokenHints.entries())
        : [],
    };
    window.localStorage.setItem(getKey(userId), JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function updateCachedPages(userId: string, nextPages: FbPage[]): void {
  const existing = readWorkspaceCache(userId);
  if (!existing) return;
  writeWorkspaceCache(userId, {
    accounts: existing.accounts,
    pages: nextPages,
    readyTokenHints: existing.readyTokenHints,
    cachedAt: existing.cachedAt,
  });
}

export function clearWorkspaceCache(userId: string): void {
  try {
    window.localStorage.removeItem(getKey(userId));
  } catch {
    // Ignore
  }
}

export function pruneWorkspaceCaches(): void {
  try {
    const now = Date.now();
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(ANY_CACHE_PREFIX)) continue;
      if (!key.startsWith(CACHE_KEY_PREFIX)) {
        keysToRemove.push(key);
        continue;
      }
      const raw = window.localStorage.getItem(key);
      if (!raw) {
        keysToRemove.push(key);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as Partial<StoredWorkspacePayload>;
        if (
          parsed.v !== 1 ||
          typeof parsed.cachedAt !== 'number' ||
          now - parsed.cachedAt > WORKSPACE_CACHE_MAX_AGE_MS
        ) {
          keysToRemove.push(key);
        }
      } catch {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

export function isWorkspaceCacheFresh(
  snapshot: WorkspaceCacheSnapshot | null,
  ttlMs = WORKSPACE_CACHE_TTL_MS
): boolean {
  if (!snapshot) return false;
  return Date.now() - snapshot.cachedAt < ttlMs;
}
