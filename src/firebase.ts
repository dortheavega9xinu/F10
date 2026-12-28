import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  increment,
  initializeFirestore,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
  type Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const PRIMARY_APP_NAME = '[DEFAULT]';
const PROVISIONER_APP_NAME = 'f10-admin-provisioner';

const app: FirebaseApp =
  getApps().find((a) => a.name === PRIMARY_APP_NAME) ?? initializeApp(firebaseConfig);

function getProvisionerApp(): FirebaseApp {
  return (
    getApps().find((a) => a.name === PROVISIONER_APP_NAME) ??
    initializeApp(firebaseConfig, PROVISIONER_APP_NAME)
  );
}

function initDatabase(firebaseApp: FirebaseApp): Firestore {
  try {
    return initializeFirestore(
      firebaseApp,
      {
        experimentalAutoDetectLongPolling: true,
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = initDatabase(app);
export const auth = getAuth(app);

export type UserRole = 'member' | 'admin';
export type UserStatus = 'active' | 'suspended';
export type AdminEventType =
  | 'account_created'
  | 'account_suspended'
  | 'account_activated'
  | 'role_updated';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  createdBy?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface SiteStats {
  totalVisits: number;
  loginChecks: number;
  successfulLogins: number;
  updatedAt: Timestamp | null;
}

export interface AdminEvent {
  id: string;
  type: AdminEventType;
  actorUid: string;
  actorEmail: string;
  targetUid: string;
  targetEmail: string;
  summary: string;
  createdAt: Timestamp | null;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();

export async function hashNormalizedEmail(email: string): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const encoder = new TextEncoder();
  const data = encoder.encode(normalized);
  const digestBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(digestBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function checkEmailExistsInDatabase(email: string): Promise<boolean> {
  const emailHash = await hashNormalizedEmail(email);
  const path = `loginLookup/${emailHash}`;
  try {
    const snap = await getDoc(doc(db, 'loginLookup', emailHash));
    if (!snap.exists()) {
      return false;
    }
    const data = snap.data();
    return Boolean(data && data.active === true);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function checkIsAdminUser(user: User | null): Promise<boolean> {
  if (!user) return false;
  if (user.email?.toLowerCase() === 'admin@articlab.org' && user.emailVerified) {
    return true;
  }
  const path = `admins/${user.uid}`;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    return snap.exists();
  } catch {
    return false;
  }
}

export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      uid: String(data.uid ?? uid),
      email: String(data.email ?? ''),
      displayName: String(data.displayName ?? ''),
      role: data.role === 'admin' ? 'admin' : 'member',
      status: data.status === 'suspended' ? 'suspended' : 'active',
      createdBy: typeof data.createdBy === 'string' ? data.createdBy : undefined,
      createdAt: (data.createdAt as Timestamp | null) ?? null,
      updatedAt: (data.updatedAt as Timestamp | null) ?? null,
    };
  } catch {
    return null;
  }
}

async function incrementSiteCounter(
  field: 'totalVisits' | 'loginChecks' | 'successfulLogins'
): Promise<void> {
  const ref = doc(db, 'siteStats', 'global');
  try {
    await updateDoc(ref, {
      [field]: increment(1),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';
    if (code === 'not-found') {
      try {
        await setDoc(ref, {
          totalVisits: field === 'totalVisits' ? 1 : 0,
          loginChecks: field === 'loginChecks' ? 1 : 0,
          successfulLogins: field === 'successfulLogins' ? 1 : 0,
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Ignore silent counter race errors
      }
    }
  }
}

export async function recordSiteVisitOncePerSession(): Promise<void> {
  const KEY = 'f10_visit_recorded';
  try {
    if (window.sessionStorage.getItem(KEY) === '1') return;
    window.sessionStorage.setItem(KEY, '1');
  } catch {
    // Proceed without sessionStorage guard if unavailable
  }
  await incrementSiteCounter('totalVisits');
}

export async function recordLoginCheck(): Promise<void> {
  await incrementSiteCounter('loginChecks');
}

export async function recordSuccessfulLogin(): Promise<void> {
  await incrementSiteCounter('successfulLogins');
}

export async function fetchAdminDashboardData(): Promise<{
  users: UserProfile[];
  stats: SiteStats;
  events: AdminEvent[];
}> {
  let stats: SiteStats = {
    totalVisits: 0,
    loginChecks: 0,
    successfulLogins: 0,
    updatedAt: null,
  };

  try {
    const statsSnap = await getDoc(doc(db, 'siteStats', 'global'));
    if (statsSnap.exists()) {
      const d = statsSnap.data();
      stats = {
        totalVisits: typeof d.totalVisits === 'number' ? d.totalVisits : 0,
        loginChecks: typeof d.loginChecks === 'number' ? d.loginChecks : 0,
        successfulLogins: typeof d.successfulLogins === 'number' ? d.successfulLogins : 0,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, 'siteStats/global');
  }

  let users: UserProfile[] = [];
  try {
    const usersQuery = query(
      collection(db, 'users'),
      orderBy('createdAt', 'desc'),
      limit(100)
    );
    const snap = await getDocs(usersQuery);
    users = snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        uid: String(d.uid ?? docSnap.id),
        email: String(d.email ?? ''),
        displayName: String(d.displayName ?? ''),
        role: d.role === 'admin' ? 'admin' : 'member',
        status: d.status === 'suspended' ? 'suspended' : 'active',
        createdBy: typeof d.createdBy === 'string' ? d.createdBy : undefined,
        createdAt: (d.createdAt as Timestamp | null) ?? null,
        updatedAt: (d.updatedAt as Timestamp | null) ?? null,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'users');
  }

  let events: AdminEvent[] = [];
  try {
    const eventsQuery = query(
      collection(db, 'adminEvents'),
      orderBy('createdAt', 'desc'),
      limit(50)
    );
    const snap = await getDocs(eventsQuery);
    events = snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: docSnap.id,
        type: (d.type as AdminEventType) ?? 'account_created',
        actorUid: String(d.actorUid ?? ''),
        actorEmail: String(d.actorEmail ?? ''),
        targetUid: String(d.targetUid ?? ''),
        targetEmail: String(d.targetEmail ?? ''),
        summary: String(d.summary ?? ''),
        createdAt: (d.createdAt as Timestamp | null) ?? null,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'adminEvents');
  }

  return { users, stats, events };
}

function generateEventId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `evt_${Date.now()}_${hex}`;
}

export async function createAccountAsAdmin(params: {
  displayName: string;
  email: string;
  password: string;
  role: UserRole;
}): Promise<UserProfile> {
  const adminUser = auth.currentUser;
  if (!adminUser) {
    throw new Error('Administrator session required.');
  }

  const normalizedEmail = params.email.trim().toLowerCase();
  const cleanName = params.displayName.trim().slice(0, 100);
  if (!cleanName) throw new Error('Display name is required.');

  // Use a secondary Firebase app so creating a new user never signs out the active admin
  const provisionerApp = getProvisionerApp();
  const provisionerAuth = getAuth(provisionerApp);

  let newUid = '';
  try {
    const credential = await createUserWithEmailAndPassword(
      provisionerAuth,
      normalizedEmail,
      params.password
    );
    newUid = credential.user.uid;
  } finally {
    await firebaseSignOut(provisionerAuth).catch(() => {});
  }

  const emailHash = await hashNormalizedEmail(normalizedEmail);
  const eventId = generateEventId();

  const batch = writeBatch(db);
  batch.set(doc(db, 'users', newUid), {
    uid: newUid,
    email: normalizedEmail,
    displayName: cleanName,
    role: params.role,
    status: 'active',
    createdBy: adminUser.uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'loginLookup', emailHash), {
    active: true,
  });
  batch.set(doc(db, 'adminEvents', eventId), {
    type: 'account_created',
    actorUid: adminUser.uid,
    actorEmail: adminUser.email ?? 'admin@articlab.org',
    targetUid: newUid,
    targetEmail: normalizedEmail,
    summary: `Created ${params.role} account for ${cleanName} (${normalizedEmail}).`,
    createdAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${newUid}`);
  }

  return {
    uid: newUid,
    email: normalizedEmail,
    displayName: cleanName,
    role: params.role,
    status: 'active',
    createdBy: adminUser.uid,
    createdAt: null,
    updatedAt: null,
  };
}

export async function updateAccountStatusAsAdmin(params: {
  target: UserProfile;
  nextStatus: UserStatus;
}): Promise<void> {
  const adminUser = auth.currentUser;
  if (!adminUser) throw new Error('Administrator session required.');

  const emailHash = await hashNormalizedEmail(params.target.email);
  const eventId = generateEventId();
  const isActivating = params.nextStatus === 'active';

  const batch = writeBatch(db);
  batch.update(doc(db, 'users', params.target.uid), {
    status: params.nextStatus,
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'loginLookup', emailHash), {
    active: isActivating,
  });
  batch.set(doc(db, 'adminEvents', eventId), {
    type: isActivating ? 'account_activated' : 'account_suspended',
    actorUid: adminUser.uid,
    actorEmail: adminUser.email ?? 'admin@articlab.org',
    targetUid: params.target.uid,
    targetEmail: params.target.email,
    summary: isActivating
      ? `Activated account for ${params.target.email}.`
      : `Suspended account for ${params.target.email}.`,
    createdAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${params.target.uid}`);
  }
}

export async function updateAccountRoleAsAdmin(params: {
  target: UserProfile;
  nextRole: UserRole;
}): Promise<void> {
  const adminUser = auth.currentUser;
  if (!adminUser) throw new Error('Administrator session required.');

  const eventId = generateEventId();
  const batch = writeBatch(db);
  batch.update(doc(db, 'users', params.target.uid), {
    role: params.nextRole,
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'adminEvents', eventId), {
    type: 'role_updated',
    actorUid: adminUser.uid,
    actorEmail: adminUser.email ?? 'admin@articlab.org',
    targetUid: params.target.uid,
    targetEmail: params.target.email,
    summary: `Changed role for ${params.target.email} to ${params.nextRole}.`,
    createdAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${params.target.uid}`);
  }
}
