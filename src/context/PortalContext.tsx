import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  BOOTSTRAPPED_UID_ALIAS_EMAIL_MAP,
  db,
  ensureOptimalAuthDomain,
  getAdminInviteDocId,
  getCachedFirstPartyAuthStatus,
  googleProvider,
  handleFirestoreError,
  isBootstrappedSuperAdminEmail,
  isBootstrappedSuperAdminUid,
  OperationType,
  type FirstPartyAuthStatus,
} from '../lib/firebase';
import { mergeWithStandardCategories } from '../lib/categories';
import { DEFAULT_PORTAL_SETTINGS } from '../lib/seedData';
import type {
  AdminInvite,
  Advertisement,
  Author,
  Category,
  EditorialNotification,
  LanguageCode,
  LiveStreamConfig,
  PortalSettings,
  PortalUser,
  TagItem,
  UserRole,
} from '../types/news';

export interface AuthErrorState {
  code: string;
  message: string;
  isUnauthorizedDomain: boolean;
  hostname: string;
  isInAppBrowser?: boolean;
  isIframeBlocked?: boolean;
  isPwaAuthBlocked?: boolean;
  isThirdPartyCookieBlocked?: boolean;
  requiredRedirectUri?: string;
}

interface PortalContextValue {
  user: User | null;
  portalUser: PortalUser | null;
  authReady: boolean;
  profileSyncing: boolean;
  signingIn: boolean;
  authError: AuthErrorState | null;
  clearAuthError: () => void;
  firstPartyAuthStatus: FirstPartyAuthStatus;
  isStaff: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  lang: LanguageCode;
  setLang: (l: LanguageCode) => void;
  settings: PortalSettings;
  categories: Category[];
  tags: TagItem[];
  authors: Author[];
  activeAds: Advertisement[];
  notifications: EditorialNotification[];
  liveStream: LiveStreamConfig | null;
  dataLoading: boolean;
  signInWithGoogle: () => Promise<void>;
  signInWithGoogleRedirect: () => Promise<void>;
  signOutUser: () => Promise<void>;
  refreshAuthProfile: () => Promise<void>;
  refreshPortalData: () => Promise<void>;
}

const REDIRECT_PENDING_KEY = 'sr_google_redirect_pending_at';

function markPendingRedirect() {
  const now = String(Date.now());
  try {
    window.sessionStorage.setItem(REDIRECT_PENDING_KEY, now);
  } catch {
    // ignore storage restriction
  }
  try {
    window.localStorage.setItem(REDIRECT_PENDING_KEY, now);
  } catch {
    // ignore storage restriction
  }
}

function consumeRecentPendingRedirect(): boolean {
  let raw = '';
  try {
    raw = window.sessionStorage.getItem(REDIRECT_PENDING_KEY) || '';
    window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
  } catch {
    // ignore
  }
  try {
    if (!raw) {
      raw = window.localStorage.getItem(REDIRECT_PENDING_KEY) || '';
    }
    window.localStorage.removeItem(REDIRECT_PENDING_KEY);
  } catch {
    // ignore
  }
  const ts = Number(raw);
  return Number.isFinite(ts) && ts > 0 && Date.now() - ts < 5 * 60 * 1000;
}

function clearPendingRedirect() {
  try {
    window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
  } catch {
    // ignore
  }
  try {
    window.localStorage.removeItem(REDIRECT_PENDING_KEY);
  } catch {
    // ignore
  }
}

function detectInAppBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /FBAN|FBAV|FB_IAB|Instagram|WhatsApp|Line\/|MicroMessenger|wv\b/i.test(ua);
}

function detectInsideIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function detectStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

const PortalContext = createContext<PortalContextValue | null>(null);

export function PortalProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [portalUser, setPortalUser] = useState<PortalUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profileSyncing, setProfileSyncing] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<AuthErrorState | null>(null);
  const [firstPartyAuthStatus, setFirstPartyAuthStatus] = useState<FirstPartyAuthStatus>(() =>
    getCachedFirstPartyAuthStatus()
  );
  const signingInRef = useRef(false);

  const clearAuthError = useCallback(() => {
    setAuthError(null);
  }, []);

  const [lang, setLangState] = useState<LanguageCode>(() => {
    if (typeof window !== 'undefined') {
      const urlLang = new URLSearchParams(window.location.search).get('lang');
      if (urlLang === 'en' || urlLang === 'bn') return urlLang;
      const saved = window.localStorage.getItem('cdp_lang');
      if (saved === 'en' || saved === 'bn') return saved;
    }
    return 'bn';
  });

  const [settings, setSettings] = useState<PortalSettings>(DEFAULT_PORTAL_SETTINGS);
  const [categories, setCategories] = useState<Category[]>(() => mergeWithStandardCategories([]));
  const [tags, setTags] = useState<TagItem[]>([]);
  const [authors, setAuthors] = useState<Author[]>([]);
  const [activeAds, setActiveAds] = useState<Advertisement[]>([]);
  const [notifications, setNotifications] = useState<EditorialNotification[]>([]);
  const [liveStream, setLiveStream] = useState<LiveStreamConfig | null>(null);
  const [dataLoading, setDataLoading] = useState(true);

  const setLang = useCallback((nextLang: LanguageCode) => {
    setLangState(nextLang);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('cdp_lang', nextLang);
      document.documentElement.lang = nextLang;
    }
  }, []);

  const resolveFirebaseUserEmail = useCallback((firebaseUser: User | null | undefined): string => {
    if (!firebaseUser) return '';
    if (firebaseUser.email) return firebaseUser.email;
    const fromProvider = firebaseUser.providerData?.find((p) => Boolean(p?.email))?.email;
    if (fromProvider) return fromProvider;
    return BOOTSTRAPPED_UID_ALIAS_EMAIL_MAP[firebaseUser.uid] || '';
  }, []);

  const hasVerifiedGoogleAccount = useCallback((firebaseUser: User | null | undefined): boolean => {
    if (!firebaseUser) return false;
    if (firebaseUser.emailVerified || isBootstrappedSuperAdminUid(firebaseUser.uid)) return true;
    return Boolean(
      firebaseUser.providerData?.some((p) => p?.providerId === 'google.com')
    );
  }, []);

  const lookupInvitedRole = useCallback(
    async (cleanEmail: string, rawEmail: string): Promise<Exclude<UserRole, 'reader'> | null> => {
      if (!cleanEmail) return null;
      const validRoles = new Set<Exclude<UserRole, 'reader'>>([
        'super_admin',
        'editor',
        'news_manager',
        'author',
        'reporter',
      ]);

      try {
        const directSnap = await getDoc(doc(db, 'admin_invites', getAdminInviteDocId(cleanEmail))).catch(
          () => null
        );
        if (directSnap && directSnap.exists()) {
          const data = directSnap.data() as Partial<AdminInvite>;
          if (data.role && validRoles.has(data.role)) return data.role;
        }

        const qLower = await getDocs(
          query(collection(db, 'admin_invites'), where('email', '==', cleanEmail), limit(1))
        ).catch(() => null);
        if (qLower && !qLower.empty) {
          const data = qLower.docs[0].data() as Partial<AdminInvite>;
          if (data.role && validRoles.has(data.role)) return data.role;
        }

        if (rawEmail && rawEmail !== cleanEmail) {
          const qRaw = await getDocs(
            query(collection(db, 'admin_invites'), where('email', '==', rawEmail), limit(1))
          ).catch(() => null);
          if (qRaw && !qRaw.empty) {
            const data = qRaw.docs[0].data() as Partial<AdminInvite>;
            if (data.role && validRoles.has(data.role)) return data.role;
          }
        }
      } catch {
        // ignore lookup failures
      }
      return null;
    },
    []
  );

  const syncUserProfile = useCallback(
    async (firebaseUser: User) => {
      setProfileSyncing(true);
      const userRef = doc(db, 'users', firebaseUser.uid);
      const rawEmail = resolveFirebaseUserEmail(firebaseUser).trim();
      const cleanEmail = rawEmail.toLowerCase();
      const persistedEmail =
        cleanEmail || rawEmail || `${firebaseUser.uid}@users.somoyreport.com`;
      const isVerified = hasVerifiedGoogleAccount(firebaseUser);
      const isBootstrapAdmin =
        isBootstrappedSuperAdminUid(firebaseUser.uid) ||
        (isBootstrappedSuperAdminEmail(cleanEmail) && isVerified);

      const safeDisplayName = (
        firebaseUser.displayName ||
        cleanEmail.split('@')[0] ||
        'Portal User'
      ).slice(0, 120);
      const safePhotoUrl = (firebaseUser.photoURL || '').slice(0, 500);

      if (isBootstrapAdmin) {
        setPortalUser((prev) => ({
          uid: firebaseUser.uid,
          email: cleanEmail || rawEmail,
          displayName: safeDisplayName || prev?.displayName || 'Super Admin',
          photoURL: safePhotoUrl || prev?.photoURL || '',
          role: 'super_admin',
          status: 'active',
        }));
      }

      const invitedRole =
        !isBootstrapAdmin && isVerified && cleanEmail
          ? await lookupInvitedRole(cleanEmail, rawEmail)
          : null;

      try {
        const snap = await getDoc(userRef);
        if (snap.exists()) {
          const existingData = snap.data() as PortalUser;
          if (isBootstrapAdmin) {
            if (
              existingData.role !== 'super_admin' ||
              existingData.status !== 'active' ||
              !existingData.uid ||
              (cleanEmail && (existingData.email || '').trim().toLowerCase() !== cleanEmail)
            ) {
              await updateDoc(userRef, {
                uid: existingData.uid || firebaseUser.uid,
                email: cleanEmail || existingData.email || persistedEmail,
                displayName: (firebaseUser.displayName || existingData.displayName || safeDisplayName).slice(
                  0,
                  120
                ),
                photoURL: (firebaseUser.photoURL || existingData.photoURL || '').slice(0, 500),
                role: 'super_admin',
                status: 'active',
                updatedAt: serverTimestamp(),
              }).catch(() => {});
            }
            setPortalUser({
              ...existingData,
              uid: existingData.uid || firebaseUser.uid,
              email: cleanEmail || existingData.email || persistedEmail,
              role: 'super_admin',
              status: 'active',
            });
          } else if (
            invitedRole &&
            existingData.status !== 'suspended' &&
            existingData.role !== invitedRole
          ) {
            let effectiveRole: UserRole = existingData.role;
            if (existingData.role === 'reader') {
              try {
                await updateDoc(userRef, {
                  uid: existingData.uid || firebaseUser.uid,
                  email:
                    existingData.email && !existingData.email.endsWith('@users.somoyreport.com')
                      ? existingData.email
                      : persistedEmail,
                  role: invitedRole,
                  displayName: (firebaseUser.displayName || existingData.displayName || safeDisplayName).slice(
                    0,
                    120
                  ),
                  photoURL: (firebaseUser.photoURL || existingData.photoURL || '').slice(0, 500),
                  updatedAt: serverTimestamp(),
                });
                effectiveRole = invitedRole;
                await firebaseUser.getIdToken(true).catch(() => {});
              } catch (upgradeErr) {
                console.warn('Could not upgrade invited role in users doc:', upgradeErr);
              }
            }
            setPortalUser({
              ...existingData,
              uid: existingData.uid || firebaseUser.uid,
              role: effectiveRole,
            });
          } else {
            if (
              cleanEmail &&
              (!existingData.email || existingData.email.endsWith('@users.somoyreport.com'))
            ) {
              await updateDoc(userRef, {
                email: cleanEmail,
                updatedAt: serverTimestamp(),
              }).catch(() => {});
            }
            setPortalUser({
              ...existingData,
              uid: existingData.uid || firebaseUser.uid,
              email:
                existingData.email && !existingData.email.endsWith('@users.somoyreport.com')
                  ? existingData.email
                  : cleanEmail || existingData.email || persistedEmail,
            });
          }

          const effectiveStaffRole = isBootstrapAdmin
            ? 'super_admin'
            : invitedRole && existingData.role === 'reader'
            ? invitedRole
            : existingData.role;
          if (effectiveStaffRole !== 'reader' && existingData.status !== 'suspended') {
            const logId = `login_${firebaseUser.uid}_${Date.now()}`;
            await setDoc(doc(db, 'activity_logs', logId), {
              actorUid: firebaseUser.uid,
              actorEmail: persistedEmail,
              actorRole: effectiveStaffRole,
              action: 'ADMIN_LOGIN',
              targetType: 'session',
              targetId: firebaseUser.uid,
              details: 'Signed in via Google Authentication',
              createdAt: serverTimestamp(),
            }).catch(() => {});
          }
          return;
        }

        const assignedRole: UserRole = isBootstrapAdmin
          ? 'super_admin'
          : invitedRole || 'reader';
        const newUserDoc: Record<string, unknown> = {
          uid: firebaseUser.uid,
          email: persistedEmail,
          displayName: safeDisplayName,
          photoURL: safePhotoUrl,
          role: assignedRole,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

        await setDoc(userRef, newUserDoc);
        setPortalUser({
          uid: firebaseUser.uid,
          email: String(newUserDoc.email),
          displayName: String(newUserDoc.displayName),
          photoURL: String(newUserDoc.photoURL),
          role: assignedRole,
          status: 'active',
        });
      } catch (error) {
        if (isBootstrapAdmin || invitedRole) {
          // Ensure a base users/{uid} record exists with real Gmail + UID even when Firebase Auth omits token.email
          await setDoc(userRef, {
            uid: firebaseUser.uid,
            email: persistedEmail,
            displayName: safeDisplayName,
            photoURL: safePhotoUrl,
            role: 'reader',
            status: 'active',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }).catch(() => {});

          if (isBootstrapAdmin) {
            console.warn('Bootstrapped Super Admin profile sync deferred:', error);
            return;
          }
          setPortalUser({
            uid: firebaseUser.uid,
            email: cleanEmail || rawEmail || persistedEmail,
            displayName: safeDisplayName,
            photoURL: safePhotoUrl,
            role: 'reader',
            status: 'active',
          });
          console.warn('Invited admin profile registered as reader pending Super Admin promotion:', error);
          return;
        }
        handleFirestoreError(error, OperationType.WRITE, `users/${firebaseUser.uid}`);
      } finally {
        setProfileSyncing(false);
      }
    },
    [resolveFirebaseUserEmail, hasVerifiedGoogleAccount, lookupInvitedRole]
  );

  const formatAuthError = useCallback((error: unknown): AuthErrorState => {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code || 'auth/unknown')
        : 'auth/unknown';
    const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
    const isUnauthorizedDomain = code === 'auth/unauthorized-domain';

    let message = 'Google লগইন সম্পন্ন করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।';
    if (isUnauthorizedDomain) {
      message = `এই ডোমেইনটি (${hostname}) Firebase Authentication-এ অনুমোদিত নয়। Firebase Console → Authentication → Settings → Authorized domains-এ "${hostname}" যোগ করুন।`;
    } else if (code === 'auth/popup-blocked') {
      message = 'ব্রাউজার লগইন পপআপ ব্লক করেছে। নিচের "Redirect দিয়ে লগইন করুন" বাটনে ক্লিক করুন অথবা পপআপ অনুমতি দিন।';
    } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      message =
        'লগইন পপআপটি সম্পূর্ণ হওয়ার আগেই বন্ধ হয়ে গেছে (অথবা PWA/ব্রাউজার পপআপ আটকে দিয়েছে)। আবার চেষ্টা করুন অথবা "Redirect দিয়ে লগইন করুন" ব্যবহার করুন।';
    } else if (code === 'auth/operation-not-supported-in-this-environment' || code === 'auth/web-storage-unsupported') {
      message = 'এই ইন-অ্যাপ বা প্রাইভেট ব্রাউজারে কুকি/স্টোরেজ সীমাবদ্ধ। অনুগ্রহ করে Chrome বা Safari ব্রাউজারে খুলে লগইন করুন।';
    } else if (code === 'auth/network-request-failed') {
      message = 'ইন্টারনেট বা Google/Firebase সার্ভারের সাথে সংযোগ পাওয়া যাচ্ছে না।';
    } else if (error instanceof Error && error.message) {
      message = error.message;
    }

    return { code, message, isUnauthorizedDomain, hostname };
  }, []);

  useEffect(() => {
    let active = true;
    let redirectResolved = false;

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && signingInRef.current) {
        signingInRef.current = false;
        setSigningIn(false);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', handlePageShow);
    }

    const initAuth = async () => {
      try {
        const fpStatus = await ensureOptimalAuthDomain();
        if (active) setFirstPartyAuthStatus(fpStatus);

        const redirectCred = await getRedirectResult(auth);
        if (!active) return;
        if (redirectCred?.user) {
          clearPendingRedirect();
          setUser(redirectCred.user);
          setAuthError(null);
          await syncUserProfile(redirectCred.user).catch((err) => {
            console.error('Failed syncing redirect user profile:', err);
          });
        } else {
          const hadPendingRedirect = consumeRecentPendingRedirect();
          if (hadPendingRedirect && !auth.currentUser) {
            const latestFp = getCachedFirstPartyAuthStatus();
            setAuthError({
              code: 'auth/redirect-blocked-cookies',
              message: latestFp.firstPartyReady
                ? 'ব্রাউজার বা PWA-তে লগইন সেশন সম্পূর্ণ হয়নি। আবার "Sign in with Google" বাটন চাপুন।'
                : 'এই ব্রাউজার বা PWA অ্যাপে তৃতীয়-পক্ষের কুকি/স্টোরেজ ব্লক থাকায় Redirect লগইন সম্পন্ন হয়নি। অনুগ্রহ করে পপআপ অনুমতি দিয়ে "Sign in with Google" চাপুন অথবা Chrome ব্রাউজারে খুলে লগইন করুন।',
              isUnauthorizedDomain: false,
              hostname: typeof window !== 'undefined' ? window.location.hostname : '',
              isPwaAuthBlocked: detectStandalonePWA(),
              isThirdPartyCookieBlocked: !latestFp.firstPartyReady,
              requiredRedirectUri: !latestFp.firstPartyReady ? latestFp.redirectUri : undefined,
            });
          }
        }
      } catch (err) {
        if (!active) return;
        clearPendingRedirect();
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code || '')
            : '';
        if (code) {
          setAuthError(formatAuthError(err));
        }
      } finally {
        redirectResolved = true;
        if (active && auth.currentUser === null) {
          setAuthReady(true);
        }
      }
    };

    void initAuth();

    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (!active) return;
      setUser(firebaseUser);
      if (firebaseUser) {
        clearPendingRedirect();
        setAuthError(null);
        try {
          await syncUserProfile(firebaseUser);
        } catch (err) {
          console.error('Failed syncing user profile:', err);
        }
        if (active) setAuthReady(true);
      } else {
        setPortalUser(null);
        if (redirectResolved && active) {
          setAuthReady(true);
        }
      }
    });

    return () => {
      active = false;
      unsub();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pageshow', handlePageShow);
      }
    };
  }, [syncUserProfile, formatAuthError]);

  // Real-time role & status listener on users/{uid} so role promotions take effect immediately on mobile
  useEffect(() => {
    if (!user?.uid) return;
    const uid = user.uid;
    const rawEmail = resolveFirebaseUserEmail(user).trim().toLowerCase();
    const isBootstrap =
      isBootstrappedSuperAdminUid(uid) ||
      (isBootstrappedSuperAdminEmail(rawEmail) && hasVerifiedGoogleAccount(user));
    let lastKnownRole: UserRole | undefined;

    const unsubProfile = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data() as PortalUser;
        const nextRole: UserRole = isBootstrap ? 'super_admin' : data.role;
        const nextStatus = isBootstrap ? 'active' : data.status;

        if (lastKnownRole && lastKnownRole !== nextRole) {
          void user.getIdToken(true).catch(() => {});
        }
        lastKnownRole = nextRole;

        setPortalUser((prev) => ({
          ...(prev || {}),
          ...data,
          uid: data.uid || uid,
          email:
            data.email && !data.email.endsWith('@users.somoyreport.com')
              ? data.email
              : rawEmail || data.email || prev?.email || '',
          role: nextRole,
          status: nextStatus,
        }));
      },
      () => {
        // ignore transient listener errors
      }
    );

    return () => {
      unsubProfile();
    };
  }, [user, resolveFirebaseUserEmail, hasVerifiedGoogleAccount]);

  const refreshPortalData = useCallback(async () => {
    setDataLoading(true);
    try {
      const [settingsSnap, catSnap, tagSnap, authorSnap, adSnap, notifSnap, liveSnap] = await Promise.all([
        getDoc(doc(db, 'settings', 'portal_config')).catch(() => null),
        getDocs(query(collection(db, 'categories'), where('isVisible', '==', true), limit(50))).catch(() => null),
        getDocs(query(collection(db, 'tags'), limit(40))).catch(() => null),
        getDocs(query(collection(db, 'authors'), where('isActive', '==', true), limit(30))).catch(() => null),
        getDocs(query(collection(db, 'advertisements'), where('isActive', '==', true), limit(30))).catch(() => null),
        getDocs(query(collection(db, 'notifications'), where('isActive', '==', true), orderBy('createdAt', 'desc'), limit(5))).catch(() => null),
        getDoc(doc(db, 'live_streams', 'main')).catch(() => null),
      ]);

      if (settingsSnap && settingsSnap.exists()) {
        const merged = { ...DEFAULT_PORTAL_SETTINGS, ...(settingsSnap.data() as PortalSettings) };
        setSettings(merged);
      }
      if (catSnap) {
        const list = catSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Category, 'id'>) }));
        setCategories(mergeWithStandardCategories(list));
      } else {
        setCategories(mergeWithStandardCategories([]));
      }
      if (tagSnap) {
        setTags(tagSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<TagItem, 'id'>) })));
      }
      if (authorSnap) {
        setAuthors(authorSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Author, 'id'>) })));
      }
      if (adSnap) {
        setActiveAds(adSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Advertisement, 'id'>) })));
      }
      if (notifSnap) {
        setNotifications(notifSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EditorialNotification, 'id'>) })));
      }
      if (liveSnap && liveSnap.exists()) {
        setLiveStream({
          id: liveSnap.id,
          ...(liveSnap.data() as Omit<LiveStreamConfig, 'id'>),
        });
      }
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshPortalData();
  }, [refreshPortalData]);

  useEffect(() => {
    let unsubLive: (() => void) | null = null;
    let attachTimer: number | null = null;
    let disposed = false;

    const attachLiveListener = () => {
      if (disposed || unsubLive) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      unsubLive = onSnapshot(
        doc(db, 'live_streams', 'main'),
        (snap) => {
          if (snap.exists()) {
            setLiveStream({
              id: snap.id,
              ...(snap.data() as Omit<LiveStreamConfig, 'id'>),
            });
          } else {
            setLiveStream(null);
          }
        },
        (err) => {
          console.warn('Live stream listener deferred:', err);
        }
      );
    };

    const handleOnline = () => {
      attachLiveListener();
    };

    if (typeof window !== 'undefined') {
      attachTimer = window.setTimeout(() => {
        attachLiveListener();
      }, 900);
      window.addEventListener('online', handleOnline);
    } else {
      attachLiveListener();
    }

    return () => {
      disposed = true;
      if (typeof window !== 'undefined') {
        if (attachTimer !== null) {
          window.clearTimeout(attachTimer);
        }
        window.removeEventListener('online', handleOnline);
      }
      if (unsubLive) {
        unsubLive();
        unsubLive = null;
      }
    };
  }, []);

  const signInWithGoogleRedirect = useCallback(async () => {
    if (signingInRef.current) return;
    if (detectInAppBrowser()) {
      setAuthError({
        code: 'auth/in-app-browser',
        message:
          'Facebook/Messenger/WhatsApp ইন-অ্যাপ ব্রাউজার থেকে Google লগইন অনুমোদিত নয়। অনুগ্রহ করে উপরের মেনু (⋮) থেকে "Open in Chrome / Safari"-তে খুলে লগইন করুন।',
        isUnauthorizedDomain: false,
        hostname: typeof window !== 'undefined' ? window.location.hostname : '',
        isInAppBrowser: true,
      });
      return;
    }
    if (detectInsideIframe()) {
      setAuthError({
        code: 'auth/iframe-redirect-blocked',
        message:
          'প্রিভিউ ফ্রেমের ভেতরে Redirect লগইন অনুমোদিত নয়। অনুগ্রহ করে নতুন ট্যাবে (Open in New Tab) খুলে লগইন করুন।',
        isUnauthorizedDomain: false,
        hostname: typeof window !== 'undefined' ? window.location.hostname : '',
        isIframeBlocked: true,
      });
      return;
    }

    signingInRef.current = true;
    setSigningIn(true);
    setAuthError(null);
    const fpStatus = await ensureOptimalAuthDomain();
    setFirstPartyAuthStatus(fpStatus);
    markPendingRedirect();
    try {
      await signInWithRedirect(auth, googleProvider);
    } catch (error) {
      clearPendingRedirect();
      setAuthError(formatAuthError(error));
      setSigningIn(false);
      signingInRef.current = false;
    }
  }, [formatAuthError]);

  const signInWithGoogle = useCallback(async () => {
    if (signingInRef.current) return;
    if (detectInAppBrowser()) {
      setAuthError({
        code: 'auth/in-app-browser',
        message:
          'Facebook/Messenger/WhatsApp ইন-অ্যাপ ব্রাউজার থেকে Google লগইন অনুমোদিত নয়। অনুগ্রহ করে উপরের মেনু (⋮) থেকে "Open in Chrome / Safari"-তে খুলে লগইন করুন।',
        isUnauthorizedDomain: false,
        hostname: typeof window !== 'undefined' ? window.location.hostname : '',
        isInAppBrowser: true,
      });
      return;
    }

    const fpStatus = getCachedFirstPartyAuthStatus();
    const isPwa = detectStandalonePWA();

    if (isPwa && fpStatus.firstPartyReady && !detectInsideIframe()) {
      await signInWithGoogleRedirect();
      return;
    }

    signingInRef.current = true;
    setSigningIn(true);
    setAuthError(null);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred?.user) {
        setUser(cred.user);
        await syncUserProfile(cred.user).catch((err) => {
          console.error('Failed syncing popup user profile:', err);
        });
      }
    } catch (error) {
      if (auth.currentUser) {
        setUser(auth.currentUser);
        await syncUserProfile(auth.currentUser).catch(() => {});
        return;
      }

      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code || '')
          : '';
      const latestFp = getCachedFirstPartyAuthStatus();

      if (isPwa && !latestFp.firstPartyReady) {
        setAuthError({
          code: code || 'auth/pwa-popup-blocked',
          message:
            'ইন্সটল করা PWA অ্যাপের ভেতর থেকে পপআপ লগইন ব্রাউজার আটকে দিয়েছে। নিচের বাটনে চাপ দিয়ে সরাসরি Chrome/Safari ব্রাউজারে খুলে লগইন করুন।',
          isUnauthorizedDomain: false,
          hostname: typeof window !== 'undefined' ? window.location.hostname : '',
          isPwaAuthBlocked: true,
          requiredRedirectUri: latestFp.redirectUri,
        });
      } else if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
        if (detectInsideIframe()) {
          setAuthError({
            code,
            message:
              'এই প্রিভিউ ফ্রেমে ব্রাউজার পপআপ ব্লক করেছে। অনুগ্রহ করে "Open in New Tab"-এ খুলে লগইন করুন অথবা পপআপ অনুমতি দিন।',
            isUnauthorizedDomain: false,
            hostname: typeof window !== 'undefined' ? window.location.hostname : '',
            isIframeBlocked: true,
          });
        } else if (latestFp.firstPartyReady || (typeof window !== 'undefined' && window.location.hostname === 'localhost')) {
          try {
            markPendingRedirect();
            await signInWithRedirect(auth, googleProvider);
            return;
          } catch (redirectErr) {
            clearPendingRedirect();
            setAuthError(formatAuthError(redirectErr));
          }
        } else {
          setAuthError(formatAuthError(error));
        }
      } else {
        setAuthError(formatAuthError(error));
      }
    } finally {
      setSigningIn(false);
      signingInRef.current = false;
    }
  }, [formatAuthError, signInWithGoogleRedirect, syncUserProfile]);

  const signOutUser = useCallback(async () => {
    clearPendingRedirect();
    await signOut(auth);
    setPortalUser(null);
    setAuthError(null);
  }, []);

  const refreshAuthProfile = useCallback(async () => {
    const current = auth.currentUser;
    if (!current) return;
    await current.reload().catch(() => {});
    await current.getIdToken(true).catch(() => {});
    try {
      await syncUserProfile(current);
    } catch (err) {
      console.error('Failed refreshing auth profile:', err);
    }
  }, [syncUserProfile]);

  const role = portalUser?.role;
  const resolvedEmail = resolveFirebaseUserEmail(user);
  const isSuperAdmin =
    isBootstrappedSuperAdminUid(user?.uid) ||
    Boolean(hasVerifiedGoogleAccount(user) && isBootstrappedSuperAdminEmail(resolvedEmail)) ||
    (role === 'super_admin' && portalUser?.status !== 'suspended');
  const isAdmin =
    isSuperAdmin || ((role === 'editor' || role === 'news_manager') && portalUser?.status !== 'suspended');
  const isStaff =
    isAdmin || ((role === 'author' || role === 'reporter') && portalUser?.status !== 'suspended');

  return (
    <PortalContext.Provider
      value={{
        user,
        portalUser,
        authReady,
        profileSyncing,
        signingIn,
        authError,
        clearAuthError,
        firstPartyAuthStatus,
        isStaff,
        isAdmin,
        isSuperAdmin,
        lang,
        setLang,
        settings,
        categories,
        tags,
        authors,
        activeAds,
        notifications,
        liveStream,
        dataLoading,
        signInWithGoogle,
        signInWithGoogleRedirect,
        signOutUser,
        refreshAuthProfile,
        refreshPortalData,
      }}
    >
      {children}
    </PortalContext.Provider>
  );
}

export function usePortal() {
  const ctx = useContext(PortalContext);
  if (!ctx) throw new Error('usePortal must be used inside PortalProvider');
  return ctx;
}
