import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  type Firestore,
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
function createDb(): Firestore {
  try {
    if (typeof window !== 'undefined') {
      return initializeFirestore(
        app,
        {
          experimentalAutoDetectLongPolling: true,
          ignoreUndefinedProperties: true,
          localCache: memoryLocalCache(),
        },
        firebaseConfig.firestoreDatabaseId
      );
    }
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}
export const db = createDb();
export const auth = getAuth(app);
export const storage = getStorage(app);

export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({ prompt: 'select_account' });

export interface FirstPartyAuthStatus {
  firstPartyReady: boolean;
  authDomain: string;
  redirectUri: string;
  clientId: string;
}

let firstPartyCheckPromise: Promise<FirstPartyAuthStatus> | null = null;
let cachedFirstPartyStatus: FirstPartyAuthStatus = {
  firstPartyReady: false,
  authDomain: firebaseConfig.authDomain,
  redirectUri:
    typeof window !== 'undefined' ? `${window.location.origin}/__/auth/handler` : '',
  clientId: firebaseConfig.oAuthClientId || '',
};

export function getCachedFirstPartyAuthStatus(): FirstPartyAuthStatus {
  return cachedFirstPartyStatus;
}

export async function ensureOptimalAuthDomain(force = false): Promise<FirstPartyAuthStatus> {
  if (typeof window === 'undefined') return cachedFirstPartyStatus;
  if (force) firstPartyCheckPromise = null;
  if (firstPartyCheckPromise) return firstPartyCheckPromise;

  firstPartyCheckPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch('/api/auth/first-party-status', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as Partial<FirstPartyAuthStatus>;
          const nextStatus: FirstPartyAuthStatus = {
            firstPartyReady: Boolean(data.firstPartyReady),
            authDomain: data.authDomain || firebaseConfig.authDomain,
            redirectUri: data.redirectUri || `${window.location.origin}/__/auth/handler`,
            clientId: data.clientId || firebaseConfig.oAuthClientId || '',
          };
          cachedFirstPartyStatus = nextStatus;
          if (nextStatus.firstPartyReady && nextStatus.authDomain) {
            auth.config.authDomain = nextStatus.authDomain;
          } else {
            auth.config.authDomain = firebaseConfig.authDomain;
          }
          return nextStatus;
        }
      } finally {
        window.clearTimeout(timer);
      }
    } catch {
      // keep default firebaseConfig.authDomain safely
    }
    return cachedFirstPartyStatus;
  })();

  return firstPartyCheckPromise;
}

export function getAdminInviteDocId(email: string): string {
  const clean = (email || '').trim().toLowerCase();
  return `inv_${clean.replace(/[^a-z0-9]/g, '_')}`.slice(0, 128);
}

export const BOOTSTRAPPED_SUPER_ADMIN_EMAIL = 'treadkingmabashar879@gmail.com';
export const BOOTSTRAPPED_SUPER_ADMIN_EMAILS = [
  'treadkingmabashar879@gmail.com',
  'mahmudreaz43@gmail.com',
  'somoyreport.news@gmail.com',
];

export const BOOTSTRAPPED_UID_EMAIL_MAP: Record<string, string> = {
  j4mF7mgAlPS5S9Se5Q3ID6Qds9w2: 'treadkingmabashar879@gmail.com',
  VR7OmFApVISiSwSgmkGrlTxoyCJ3: 'mahmudreaz43@gmail.com',
  UVTS9B7eIYRu4BLdsZr7vj8jEs83: 'somoyreport.news@gmail.com',
};

export const BOOTSTRAPPED_UID_ALIAS_EMAIL_MAP: Record<string, string> = {
  ...BOOTSTRAPPED_UID_EMAIL_MAP,
  UVTS9B7elYRu4BLdsZr7vj8jEs83: 'somoyreport.news@gmail.com',
  VR7OmFApVISiSwSgmkGrITxoyCJ3: 'mahmudreaz43@gmail.com',
  VR7OmFApVlSiSwSgmkGrlTxoyCJ3: 'mahmudreaz43@gmail.com',
  VR7OmFApVlSiSwSgmkGrITxoyCJ3: 'mahmudreaz43@gmail.com',
};

export const BOOTSTRAPPED_SUPER_ADMIN_UIDS = Object.keys(BOOTSTRAPPED_UID_ALIAS_EMAIL_MAP);

export function isBootstrappedSuperAdminEmail(email?: string | null): boolean {
  const clean = (email || '').trim().toLowerCase();
  return Boolean(clean) && BOOTSTRAPPED_SUPER_ADMIN_EMAILS.includes(clean);
}

export function isBootstrappedSuperAdminUid(uid?: string | null): boolean {
  const clean = (uid || '').trim();
  return Boolean(clean) && BOOTSTRAPPED_SUPER_ADMIN_UIDS.includes(clean);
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

async function verifyFirestoreRestReachable(): Promise<boolean> {
  try {
    const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || '(default)');
    const projectId = encodeURIComponent(firebaseConfig.projectId);
    const apiKey = encodeURIComponent(firebaseConfig.apiKey);
    const resp = await fetch(
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/settings/portal_config?key=${apiKey}`,
      { method: 'GET', cache: 'no-store' }
    );
    return resp.status === 200 || resp.status === 403;
  } catch {
    return false;
  }
}

let connectionTested = false;
export async function testConnection(): Promise<void> {
  if (connectionTested) return;
  connectionTested = true;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }

  const probe = () => getDocFromServer(doc(db, 'test', 'connection'));

  try {
    await probe();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes('the client is offline') && !msg.includes('unavailable')) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }

    try {
      await probe();
    } catch (retryError) {
      const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
      if (retryMsg.includes('the client is offline')) {
        const restOk = await verifyFirestoreRestReachable();
        if (!restOk) {
          console.error('Please check your Firebase configuration.');
        }
      }
    }
  }
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'complete') {
    setTimeout(() => {
      void testConnection();
    }, 1200);
  } else {
    window.addEventListener(
      'load',
      () => {
        setTimeout(() => {
          void testConnection();
        }, 1200);
      },
      { once: true }
    );
  }
}
