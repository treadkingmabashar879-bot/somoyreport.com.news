import React, { useCallback, useEffect, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  CheckCircle2,
  Facebook,
  Linkedin,
  Plus,
  Save,
  Shield,
  Trash2,
  Youtube,
} from 'lucide-react';
import { usePortal } from '../../context/PortalContext';
import {
  BOOTSTRAPPED_SUPER_ADMIN_EMAILS,
  BOOTSTRAPPED_UID_EMAIL_MAP,
  db,
  getAdminInviteDocId,
  handleFirestoreError,
  OperationType,
} from '../../lib/firebase';
import { getEffectiveArticleViews } from '../../lib/articleViews';
import { formatPortalDate } from '../../lib/i18n';
import { DEFAULT_HOMEPAGE_SECTIONS, DEFAULT_LEGAL_PAGES } from '../../lib/seedData';
import type {
  ActivityLog,
  AdminInvite,
  Article,
  HomepageSectionConfig,
  LegalPageContent,
  LegalPageKey,
  PortalSettings,
  PortalUser,
  UserRole,
} from '../../types/news';

interface SettingsSecurityPanelProps {
  mode: 'seo' | 'customization' | 'language' | 'analytics' | 'users' | 'security' | 'general';
  articles: Article[];
  usersList: PortalUser[];
  activityLogs: ActivityLog[];
  onRefresh: () => Promise<void>;
}

const LEGAL_KEYS: { key: LegalPageKey; label: string }[] = [
  { key: 'about', label: 'About Us' },
  { key: 'contact', label: 'Contact Us' },
  { key: 'privacy', label: 'Privacy Policy' },
  { key: 'terms', label: 'Terms & Conditions' },
  { key: 'disclaimer', label: 'Disclaimer' },
  { key: 'editorialPolicy', label: 'Editorial Policy' },
  { key: 'correctionsPolicy', label: 'Corrections Policy' },
  { key: 'advertisementPolicy', label: 'Advertisement Policy' },
  { key: 'copyrightPolicy', label: 'Copyright Policy' },
];

export function SettingsSecurityPanel({
  mode,
  articles,
  usersList,
  activityLogs,
  onRefresh,
}: SettingsSecurityPanelProps) {
  const { user, settings, isSuperAdmin, firstPartyAuthStatus, refreshPortalData } = usePortal();

  const [form, setForm] = useState<PortalSettings>(settings);
  const [selectedLegalKey, setSelectedLegalKey] = useState<LegalPageKey>('about');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [serverStats, setServerStats] = useState<{ todayVisitors: number; totalViews: number } | null>(null);
  const [adminInvites, setAdminInvites] = useState<AdminInvite[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<UserRole, 'reader'>>('editor');
  const [grantUid, setGrantUid] = useState('');
  const [grantUidRole, setGrantUidRole] = useState<Exclude<UserRole, 'reader'>>('editor');
  const [inviteSaving, setInviteSaving] = useState(false);
  const [inviteMsg, setInviteMsg] = useState<string | null>(null);
  const [copiedUserUid, setCopiedUserUid] = useState<string | null>(null);

  const loadAdminInvites = useCallback(async () => {
    if (!isSuperAdmin) return;
    try {
      const snap = await getDocs(query(collection(db, 'admin_invites'), limit(200)));
      const invites = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<AdminInvite, 'id'>) }));
      setAdminInvites(invites);

      const inviteMap = new Map<string, AdminInvite>();
      invites.forEach((inv) => {
        const clean = (inv.email || '').trim().toLowerCase();
        if (clean) inviteMap.set(clean, inv);
      });

      const pendingPromotions = usersList.filter((u) => {
        const clean = (u.email || '').trim().toLowerCase();
        const inv = clean ? inviteMap.get(clean) : undefined;
        return Boolean(inv && u.role === 'reader' && u.status !== 'suspended');
      });

      if (pendingPromotions.length > 0) {
        await Promise.allSettled(
          pendingPromotions.map((u) => {
            const inv = inviteMap.get((u.email || '').trim().toLowerCase())!;
            return updateDoc(doc(db, 'users', u.uid), {
              uid: u.uid,
              role: inv.role,
              status: 'active',
              updatedAt: serverTimestamp(),
            });
          })
        );
        await onRefresh();
      }
    } catch {
      // ignore if unauthorized
    }
  }, [isSuperAdmin, usersList, onRefresh]);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    if (mode === 'analytics') {
      fetch('/api/analytics/summary')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setServerStats(d))
        .catch(() => {});
    } else if (mode === 'users') {
      void loadAdminInvites();
    }
  }, [mode, loadAdminInvites]);

  const handleSaveSettings = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!isSuperAdmin) return;
    setSaving(true);
    setSavedNotice(null);
    setErrorMsg(null);
    try {
      const normalizeSocialUrl = (raw?: string): string => {
        const trimmed = (raw || '').trim().slice(0, 300);
        if (!trimmed) return '';
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        return `https://${trimmed}`;
      };

      await setDoc(doc(db, 'settings', 'portal_config'), {
        brandNameBn: form.brandNameBn.trim() || 'সময় রিপোর্ট',
        brandNameEn: form.brandNameEn.trim() || 'SOMOY REPORT',
        taglineBn: form.taglineBn || '',
        taglineEn: form.taglineEn || '',
        logoUrl: form.logoUrl || '',
        faviconUrl: form.faviconUrl || '',
        contactEmail: form.contactEmail || '',
        contactPhone: form.contactPhone || '',
        officeAddress: form.officeAddress || '',
        socialLinks: {
          youtube: normalizeSocialUrl(form.socialLinks?.youtube),
          facebook: normalizeSocialUrl(form.socialLinks?.facebook),
          linkedin: normalizeSocialUrl(form.socialLinks?.linkedin),
          x: normalizeSocialUrl(form.socialLinks?.x),
        },
        defaultLanguage: form.defaultLanguage || 'bn',
        timezone: form.timezone || 'Asia/Dhaka',
        dateFormat: form.dateFormat || 'DD MMM YYYY',
        maintenanceMode: false,
        ga4MeasurementId: form.ga4MeasurementId || '',
        seoTitleDefault: form.seoTitleDefault || '',
        seoDescriptionDefault: form.seoDescriptionDefault || '',
        googleSiteVerification: form.googleSiteVerification || '',
        homepageSections: form.homepageSections || DEFAULT_HOMEPAGE_SECTIONS,
        legalPages: form.legalPages || DEFAULT_LEGAL_PAGES,
        updatedAt: serverTimestamp(),
      });
      await refreshPortalData();
      setSavedNotice('Settings saved and synchronized.');
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.WRITE, 'settings/portal_config');
      } catch (formatted) {
        setErrorMsg(formatted instanceof Error ? formatted.message : 'সেটিংস সেভ করতে ব্যর্থ হয়েছে।');
      }
    } finally {
      setSaving(false);
    }
  };

  if (mode === 'analytics') {
    const published = articles.filter((a) => a.status === 'published');
    const totalArticleReads = articles.reduce(
      (sum, a) => sum + getEffectiveArticleViews(a.id, a.viewsCount),
      0
    );
    const topArticles = [...published]
      .sort(
        (a, b) =>
          getEffectiveArticleViews(b.id, b.viewsCount) -
          getEffectiveArticleViews(a.id, a.viewsCount)
      )
      .slice(0, 8);
    const ga4Configured = Boolean(settings.ga4MeasurementId?.trim());

    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs text-slate-500">Tracked Article Page Views (Firestore)</div>
            <div className="text-2xl font-bold text-[#0B1B36] mt-1 tabular-nums">
              {totalArticleReads.toLocaleString()}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs text-slate-500">Today&apos;s Session Visitors (Server Telemetry)</div>
            <div className="text-2xl font-bold text-[#0B1B36] mt-1 tabular-nums">
              {serverStats?.todayVisitors ?? 0}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs text-slate-500">Google Analytics 4 Integration</div>
            <div className="text-sm font-bold text-[#0B1B36] mt-2">
              {ga4Configured ? `Configured (${settings.ga4MeasurementId})` : 'Not Configured'}
            </div>
            {!ga4Configured && (
              <p className="text-[11px] text-slate-400 mt-1">
                Device, geographic, and traffic source breakdowns require a GA4 Measurement ID in SEO Settings.
              </p>
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center gap-2 mb-4">
            <BarChart3 className="w-4 h-4 text-[#0B1B36]" />
            <h2 className="text-sm font-bold text-[#0B1B36]">Most-Read Published Articles (Real Counts)</h2>
          </div>
          <div className="divide-y divide-slate-100 text-xs">
            {topArticles.map((art, i) => (
              <div key={art.id} className="py-2.5 flex items-center justify-between gap-4">
                <div className="truncate">
                  <span className="font-mono-tabular text-slate-400 mr-2">{i + 1}.</span>
                  <span className="font-semibold text-[#0B1B36]">{art.headlineEn || art.headlineBn}</span>
                  <span className="ml-2 text-slate-400 capitalize">· {art.categorySlug}</span>
                </div>
                <span className="font-mono-tabular font-bold text-[#0B1B36] shrink-0">
                  {getEffectiveArticleViews(art.id, art.viewsCount).toLocaleString()} views
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'users') {
    const handleAddAdminInvite = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!isSuperAdmin || !user) return;
      const clean = inviteEmail.trim().toLowerCase();
      if (!clean || !clean.includes('@')) {
        setInviteMsg('সঠিক জিমেইল / ইমেইল ঠিকানা লিখুন।');
        return;
      }
      setInviteSaving(true);
      setInviteMsg(null);
      setErrorMsg(null);
      try {
        const inviteDocId = getAdminInviteDocId(clean);
        await setDoc(doc(db, 'admin_invites', inviteDocId), {
          email: clean,
          role: inviteRole,
          invitedBy: user.uid,
          createdAt: serverTimestamp(),
        });

        const matchingUsers = usersList.filter((u) => (u.email || '').trim().toLowerCase() === clean);
        const updatedUids = new Set<string>();
        if (matchingUsers.length > 0) {
          await Promise.all(
            matchingUsers.map((m) => {
              updatedUids.add(m.uid);
              return updateDoc(doc(db, 'users', m.uid), {
                uid: m.uid,
                role: inviteRole,
                status: 'active',
                updatedAt: serverTimestamp(),
              });
            })
          );
        }

        const emailMatchSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', clean), limit(10))
        ).catch(() => null);
        if (emailMatchSnap && !emailMatchSnap.empty) {
          await Promise.all(
            emailMatchSnap.docs
              .filter((d) => !updatedUids.has(d.id))
              .map((d) =>
                updateDoc(d.ref, {
                  uid: d.id,
                  role: inviteRole,
                  status: 'active',
                  updatedAt: serverTimestamp(),
                })
              )
          );
        }

        setInviteEmail('');
        setInviteMsg(`${clean}-কে "${inviteRole}" অ্যাক্সেস দেওয়া হয়েছে।`);
        await Promise.all([loadAdminInvites(), onRefresh()]);
      } catch (err) {
        setInviteMsg(err instanceof Error ? err.message : 'অ্যাক্সেস যুক্ত করতে সমস্যা হয়েছে।');
      } finally {
        setInviteSaving(false);
      }
    };

    const handleGrantByUid = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!isSuperAdmin || !user) return;
      const cleanUid = grantUid.trim();
      if (!/^[a-zA-Z0-9_-]{4,128}$/.test(cleanUid)) {
        setErrorMsg('সঠিক User ID (UID) দিন।');
        return;
      }
      setInviteSaving(true);
      setErrorMsg(null);
      setInviteMsg(null);
      try {
        const targetRef = doc(db, 'users', cleanUid);
        const snap = await getDoc(targetRef);
        if (snap.exists()) {
          await updateDoc(targetRef, {
            uid: cleanUid,
            role: grantUidRole,
            status: 'active',
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(targetRef, {
            uid: cleanUid,
            email: `${cleanUid}@users.somoyreport.com`,
            displayName: 'Editorial Admin',
            photoURL: '',
            role: grantUidRole,
            status: 'active',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        setGrantUid('');
        setInviteMsg(`UID (${cleanUid})-কে "${grantUidRole}" অ্যাক্সেস দেওয়া হয়েছে।`);
        await onRefresh();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'UID অ্যাক্সেস যুক্ত করতে ব্যর্থ হয়েছে।');
      } finally {
        setInviteSaving(false);
      }
    };

    const registeredByEmail = new Map<string, PortalUser>();
    const registeredByUid = new Set<string>();
    const mergedUsers: PortalUser[] = [...usersList];

    mergedUsers.forEach((u) => {
      registeredByUid.add(u.uid);
      const clean = (u.email || '').trim().toLowerCase();
      if (clean) registeredByEmail.set(clean, u);
    });

    for (const [bootUid, bootEmail] of Object.entries(BOOTSTRAPPED_UID_EMAIL_MAP)) {
      const cleanBootEmail = bootEmail.trim().toLowerCase();
      if (!registeredByUid.has(bootUid) && !registeredByEmail.has(cleanBootEmail)) {
        const synthetic: PortalUser = {
          uid: bootUid,
          email: cleanBootEmail,
          displayName: cleanBootEmail.split('@')[0] || 'Super Admin',
          photoURL: '',
          role: 'super_admin',
          status: 'active',
        };
        mergedUsers.push(synthetic);
        registeredByUid.add(bootUid);
        registeredByEmail.set(cleanBootEmail, synthetic);
      }
    }

    const unmatchedInvites = adminInvites.filter((inv) => {
      const clean = (inv.email || '').trim().toLowerCase();
      return clean && !registeredByEmail.has(clean);
    });

    const handleCopyUid = (uid: string) => {
      navigator.clipboard?.writeText(uid).catch(() => {});
      setCopiedUserUid(uid);
      setTimeout(() => {
        setCopiedUserUid((prev) => (prev === uid ? null : prev));
      }, 1800);
    };

    const handleUserRoleChange = async (u: PortalUser, nextRole: UserRole) => {
      setErrorMsg(null);
      const safeEmail = (u.email || '').trim() || `${u.uid}@users.somoyreport.com`;
      const safeName = (u.displayName || safeEmail.split('@')[0] || 'Portal User').trim().slice(0, 120);
      try {
        await setDoc(
          doc(db, 'users', u.uid),
          {
            uid: u.uid,
            email: safeEmail,
            displayName: safeName,
            photoURL: (u.photoURL || '').slice(0, 500),
            role: nextRole,
            status: u.status || 'active',
            updatedAt: serverTimestamp(),
            ...(usersList.some((existing) => existing.uid === u.uid) ? {} : { createdAt: serverTimestamp() }),
          },
          { merge: true }
        );
        await onRefresh();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'রোল আপডেট করতে ব্যর্থ হয়েছে।');
      }
    };

    const handleUserStatusToggle = async (u: PortalUser) => {
      setErrorMsg(null);
      const safeEmail = (u.email || '').trim() || `${u.uid}@users.somoyreport.com`;
      const safeName = (u.displayName || safeEmail.split('@')[0] || 'Portal User').trim().slice(0, 120);
      try {
        await setDoc(
          doc(db, 'users', u.uid),
          {
            uid: u.uid,
            email: safeEmail,
            displayName: safeName,
            photoURL: (u.photoURL || '').slice(0, 500),
            role: u.role || 'reader',
            status: u.status === 'active' ? 'suspended' : 'active',
            updatedAt: serverTimestamp(),
            ...(usersList.some((existing) => existing.uid === u.uid) ? {} : { createdAt: serverTimestamp() }),
          },
          { merge: true }
        );
        await onRefresh();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'স্ট্যাটাস আপডেট করতে ব্যর্থ হয়েছে।');
      }
    };

    return (
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-[#0B1B36]">
              Admin &amp; Editorial Users ({mergedUsers.length + unmatchedInvites.length})
            </h2>
            <p className="text-xs text-slate-500">
              সরাসরি নিউজ পাবলিশ ও লাইভ ব্রডকাস্ট চালানোর জন্য <strong>Editor</strong>, <strong>News Manager</strong> অথবা{' '}
              <strong>Super Admin</strong> রোল দিন। (Author/Reporter শুধু ড্রাফট করতে পারে)।
            </p>
          </div>
        </div>

        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-md text-xs text-emerald-950 space-y-1.5">
          <div className="font-bold flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-700" />
            <span>সিস্টেম অনুমোদিত Super Admin অ্যাকাউন্টসমূহ (Auto-Verified):</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {BOOTSTRAPPED_SUPER_ADMIN_EMAILS.map((email) => (
              <span
                key={email}
                className="px-2.5 py-1 bg-white border border-emerald-300 rounded font-mono text-[11px] font-semibold text-[#0B1B36]"
              >
                {email}
              </span>
            ))}
          </div>
          <p className="text-[11px] text-emerald-900">
            এই ইমেইলগুলো Google দিয়ে লগইন করা মাত্রই স্বয়ংক্রিয়ভাবে Super Admin অ্যাক্সেস পাবে। অন্য কোনো জিমেইলকে এডমিন অ্যাক্সেস দিতে নিচের ফর্ম থেকে যোগ করুন।
          </p>
        </div>

        {!firstPartyAuthStatus.firstPartyReady &&
          firstPartyAuthStatus.redirectUri &&
          typeof window !== 'undefined' &&
          !window.location.hostname.endsWith('.run.app') &&
          window.location.hostname !== 'localhost' && (
            <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-950 space-y-1.5">
              <div className="font-bold">
                PWA ও মোবাইল ব্রাউজারে দ্রুত Google লগইনের জন্য (First-Party OAuth Setup):
              </div>
              <p className="text-[11px] leading-relaxed">
                Google Cloud Console → APIs &amp; Services → Credentials → OAuth 2.0 Client-এর{' '}
                <strong>Authorized redirect URIs</strong>-এ নিচের লিংকটি যুক্ত করলে Chrome/Safari/PWA সব জায়গায় Redirect ও Popup লগইন নির্বিঘ্নে কাজ করবে:
              </p>
              <code className="block px-2.5 py-1.5 bg-white border border-amber-300 rounded font-mono text-[11px] select-all break-all">
                {firstPartyAuthStatus.redirectUri}
              </code>
            </div>
          )}

        {isSuperAdmin && (
          <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-4">
            <div className="space-y-2">
              <div className="text-xs font-bold text-[#0B1B36]">
                নতুন এডমিন / এডিটর জিমেইল অনুমোদন দিন (Pre-Authorize Gmail Access)
              </div>
              <form onSubmit={handleAddAdminInvite} className="flex flex-col sm:flex-row gap-2 text-xs">
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="example@gmail.com"
                  className="flex-1 px-3 py-2 border border-slate-300 rounded bg-white"
                />
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as Exclude<UserRole, 'reader'>)}
                  className="px-3 py-2 border border-slate-300 rounded bg-white"
                >
                  <option value="editor">Editor (নিউজ পাবলিশ ও লাইভ)</option>
                  <option value="news_manager">News Manager (নিউজ পাবলিশ ও লাইভ)</option>
                  <option value="super_admin">Super Admin (পূর্ণ নিয়ন্ত্রণ)</option>
                  <option value="author">Author (শুধু ড্রাফট — পাবলিশ/লাইভ নয়)</option>
                  <option value="reporter">Reporter (শুধু ড্রাফট — পাবলিশ/লাইভ নয়)</option>
                </select>
                <button
                  type="submit"
                  disabled={inviteSaving}
                  className="px-4 py-2 bg-[#0B1B36] hover:bg-slate-800 text-white font-semibold rounded inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{inviteSaving ? 'Saving...' : 'Grant Access'}</span>
                </button>
              </form>
            </div>

            <div className="pt-3 border-t border-slate-200 space-y-2">
              <div className="text-[11px] font-bold text-[#0B1B36]">
                অথবা সরাসরি User ID (UID) দিয়ে এডমিন চালু করুন (Mobile Fallback):
              </div>
              <form onSubmit={handleGrantByUid} className="flex flex-col sm:flex-row gap-2 text-xs">
                <input
                  type="text"
                  required
                  value={grantUid}
                  onChange={(e) => setGrantUid(e.target.value)}
                  placeholder="User UID পেস্ট করুন (যেমন: UVTS9B7eIY...)"
                  className="flex-1 px-3 py-2 border border-slate-300 rounded bg-white font-mono"
                />
                <select
                  value={grantUidRole}
                  onChange={(e) => setGrantUidRole(e.target.value as Exclude<UserRole, 'reader'>)}
                  className="px-3 py-2 border border-slate-300 rounded bg-white"
                >
                  <option value="editor">Editor (নিউজ পাবলিশ ও লাইভ)</option>
                  <option value="news_manager">News Manager (নিউজ পাবলিশ ও লাইভ)</option>
                  <option value="super_admin">Super Admin (পূর্ণ নিয়ন্ত্রণ)</option>
                </select>
                <button
                  type="submit"
                  disabled={inviteSaving}
                  className="px-4 py-2 bg-[#2563EB] hover:bg-blue-700 text-white font-semibold rounded inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
                >
                  <span>Activate UID</span>
                </button>
              </form>
            </div>

            {inviteMsg && <div className="text-xs font-medium text-emerald-700">{inviteMsg}</div>}
            {adminInvites.length > 0 && (
              <div className="pt-2 border-t border-slate-200 space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-500 uppercase">
                  Pre-Authorized Gmail Invites ({adminInvites.length})
                </div>
                <div className="flex flex-wrap gap-2">
                  {adminInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="inline-flex items-center gap-2 px-2.5 py-1 bg-white border border-slate-200 rounded text-xs"
                    >
                      <span className="font-mono text-[#0B1B36]">{inv.email}</span>
                      <span className="text-[10px] uppercase font-semibold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded">
                        {inv.role}
                      </span>
                      <button
                        type="button"
                        title="Revoke invite"
                        onClick={async () => {
                          setErrorMsg(null);
                          try {
                            await deleteDoc(doc(db, 'admin_invites', inv.id));
                            await loadAdminInvites();
                          } catch (err) {
                            setErrorMsg(err instanceof Error ? err.message : 'ইনভাইট বাতিল করতে ব্যর্থ হয়েছে।');
                          }
                        }}
                        className="text-slate-400 hover:text-red-600"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="p-3 bg-red-50 border border-red-200 text-red-800 text-xs rounded break-words">
            {errorMsg}
          </div>
        )}

        {/* Mobile Card View (Prevents horizontal column clipping) */}
        <div className="md:hidden space-y-3">
          {mergedUsers.map((u) => (
            <div key={u.uid} className="p-3.5 border border-slate-200 rounded-lg bg-slate-50/60 space-y-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-bold text-[#0B1B36] truncate">{u.displayName}</div>
                  <div className="text-slate-700 break-all">{u.email}</div>
                </div>
                {isSuperAdmin ? (
                  <button
                    type="button"
                    onClick={() => void handleUserStatusToggle(u)}
                    className={`px-2 py-0.5 rounded text-[11px] font-semibold border shrink-0 ${
                      u.status === 'active'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-red-50 text-red-700 border-red-200'
                    }`}
                  >
                    {u.status}
                  </button>
                ) : (
                  <span className="text-[11px] font-semibold">{u.status}</span>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 bg-white border border-slate-200 rounded px-2.5 py-1.5">
                <div className="min-w-0">
                  <span className="text-[10px] font-semibold uppercase text-slate-400 mr-1.5">UID:</span>
                  <span className="font-mono text-[11px] text-[#0B1B36] break-all select-all">{u.uid}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyUid(u.uid)}
                  className="px-2 py-0.5 text-[10px] font-semibold border border-slate-300 rounded bg-slate-50 text-[#0B1B36] shrink-0"
                >
                  {copiedUserUid === u.uid ? 'Copied' : 'Copy'}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {isSuperAdmin ? (
                  <select
                    value={u.role}
                    onChange={(e) => void handleUserRoleChange(u, e.target.value as UserRole)}
                    className="flex-1 px-2.5 py-1.5 border border-slate-300 rounded bg-white text-xs font-medium"
                  >
                    <option value="super_admin">Super Admin (Full)</option>
                    <option value="editor">Editor (Publish + Live)</option>
                    <option value="news_manager">News Manager (Publish + Live)</option>
                    <option value="author">Author (Draft Only)</option>
                    <option value="reporter">Reporter (Draft Only)</option>
                    <option value="reader">Reader (No Admin)</option>
                  </select>
                ) : (
                  <span className="capitalize font-semibold">{u.role}</span>
                )}
                {(u.role === 'author' || u.role === 'reporter') && (
                  <span className="px-2 py-0.5 text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 rounded">
                    Draft Only
                  </span>
                )}
              </div>
            </div>
          ))}

          {unmatchedInvites.map((inv) => (
            <div key={inv.id} className="p-3.5 border border-blue-200 rounded-lg bg-blue-50/40 space-y-2 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-bold text-[#0B1B36] flex items-center gap-1.5">
                    <span>{inv.email.split('@')[0]}</span>
                    <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-blue-100 text-blue-800 rounded">
                      Invited
                    </span>
                  </div>
                  <div className="text-slate-700 break-all">{inv.email}</div>
                </div>
                {isSuperAdmin && (
                  <button
                    type="button"
                    title="Revoke invite"
                    onClick={async () => {
                      setErrorMsg(null);
                      try {
                        await deleteDoc(doc(db, 'admin_invites', inv.id));
                        await loadAdminInvites();
                      } catch (err) {
                        setErrorMsg(err instanceof Error ? err.message : 'ইনভাইট বাতিল করতে ব্যর্থ হয়েছে।');
                      }
                    }}
                    className="p-1 text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <div className="text-[11px] text-slate-500 bg-white border border-blue-100 rounded px-2.5 py-1.5">
                UID: প্রথমবার Google লগইন করলেই স্বয়ংক্রিয়ভাবে যুক্ত হবে (Pending First Login)
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="px-2 py-0.5 text-[11px] font-semibold bg-white border border-blue-200 text-blue-800 rounded uppercase">
                  {inv.role}
                </span>
                <span className="text-[11px] text-slate-500">pending login</span>
              </div>
            </div>
          ))}
        </div>

        {/* Desktop Table View */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-[11px] uppercase text-slate-500">
                <th className="py-2 pr-4">User</th>
                <th className="py-2 px-3">Email &amp; UID</th>
                <th className="py-2 px-3">Role</th>
                <th className="py-2 pl-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {mergedUsers.map((u) => (
                <tr key={u.uid}>
                  <td className="py-2.5 pr-4 font-semibold text-[#0B1B36]">{u.displayName}</td>
                  <td className="py-2.5 px-3 text-slate-600">
                    <div>{u.email}</div>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <span className="text-[11px] font-mono text-slate-500 select-all">{u.uid}</span>
                      <button
                        type="button"
                        onClick={() => handleCopyUid(u.uid)}
                        className="px-1.5 py-0.5 text-[10px] border border-slate-200 rounded bg-slate-50 text-slate-600 hover:text-[#0B1B36]"
                      >
                        {copiedUserUid === u.uid ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </td>
                  <td className="py-2.5 px-3">
                    {isSuperAdmin ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          value={u.role}
                          onChange={(e) => void handleUserRoleChange(u, e.target.value as UserRole)}
                          className="px-2 py-1 border border-slate-200 rounded bg-white text-xs"
                        >
                          <option value="super_admin">Super Admin (Full)</option>
                          <option value="editor">Editor (Publish + Live)</option>
                          <option value="news_manager">News Manager (Publish + Live)</option>
                          <option value="author">Author (Draft Only)</option>
                          <option value="reporter">Reporter (Draft Only)</option>
                          <option value="reader">Reader (No Admin)</option>
                        </select>
                        {(u.role === 'author' || u.role === 'reporter') && (
                          <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 rounded">
                            Draft Only
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="capitalize">{u.role}</span>
                    )}
                  </td>
                  <td className="py-2.5 pl-3">
                    {isSuperAdmin ? (
                      <button
                        type="button"
                        onClick={() => void handleUserStatusToggle(u)}
                        className={`px-2 py-1 border rounded text-[11px] font-semibold ${
                          u.status === 'active'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-red-50 text-red-700 border-red-200'
                        }`}
                      >
                        {u.status}
                      </button>
                    ) : (
                      <span>{u.status}</span>
                    )}
                  </td>
                </tr>
              ))}
              {unmatchedInvites.map((inv) => (
                <tr key={inv.id} className="bg-blue-50/30">
                  <td className="py-2.5 pr-4 font-semibold text-[#0B1B36]">
                    <span>{inv.email.split('@')[0]}</span>
                    <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-semibold bg-blue-100 text-blue-800 rounded">
                      Invited
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-slate-600">
                    <div>{inv.email}</div>
                    <div className="text-[11px] text-slate-400">
                      UID: প্রথমবার লগইন করলে স্বয়ংক্রিয় যুক্ত হবে (Pending First Login)
                    </div>
                  </td>
                  <td className="py-2.5 px-3">
                    <span className="px-2 py-1 bg-white border border-blue-200 text-blue-800 rounded text-[11px] font-semibold uppercase">
                      {inv.role}
                    </span>
                  </td>
                  <td className="py-2.5 pl-3">
                    <span className="text-[11px] text-slate-500">pending login</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (mode === 'security') {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-[#0B1B36]" />
          <h2 className="text-base font-bold text-[#0B1B36]">Security & Editorial Activity Logs</h2>
        </div>
        <div className="divide-y divide-slate-100 text-xs">
          {activityLogs.length === 0 && (
            <p className="py-8 text-center text-slate-400">No logged actions yet.</p>
          )}
          {activityLogs.map((log) => (
            <div key={log.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <span className="font-mono font-semibold text-[#0B1B36]">{log.action}</span>
                <span className="text-slate-500 ml-2">by {log.actorEmail}</span>
                {log.details && <span className="text-slate-400 ml-2">· {log.details}</span>}
              </div>
              <span className="text-slate-400 tabular-nums">{formatPortalDate(log.createdAt, 'en')}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Homepage Customization / Section Ordering
  if (mode === 'customization') {
    const sectionsList: HomepageSectionConfig[] = [
      ...(form.homepageSections || DEFAULT_HOMEPAGE_SECTIONS),
    ].sort((a, b) => a.order - b.order);

    const moveSection = (idx: number, dir: -1 | 1) => {
      const target = idx + dir;
      if (target < 0 || target >= sectionsList.length) return;
      const copy = [...sectionsList];
      const [moved] = copy.splice(idx, 1);
      copy.splice(target, 0, moved);
      const reindexed = copy.map((s, i) => ({ ...s, order: i + 1 }));
      setForm({ ...form, homepageSections: reindexed });
    };

    return (
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-[#0B1B36]">Homepage Section Layout</h2>
            <p className="text-xs text-slate-500">Enable, disable, and reorder dynamic homepage sections.</p>
          </div>
          <button
            type="button"
            disabled={saving || !isSuperAdmin}
            onClick={() => handleSaveSettings()}
            className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] text-white rounded flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Save Layout</span>
          </button>
        </div>

        {savedNotice && <div className="text-xs text-emerald-700 font-medium">{savedNotice}</div>}
        {errorMsg && <div className="text-xs text-red-700 font-medium break-words">{errorMsg}</div>}

        <div className="divide-y divide-slate-100 text-xs">
          {sectionsList.map((sec, idx) => (
            <div key={sec.id} className="py-2.5 flex items-center justify-between gap-4">
              <label className="flex items-center gap-3">
                <input
                  type="checkbox"
                  checked={sec.enabled}
                  onChange={() => {
                    const updated = sectionsList.map((s) =>
                      s.id === sec.id ? { ...s, enabled: !s.enabled } : s
                    );
                    setForm({ ...form, homepageSections: updated });
                  }}
                />
                <span className="font-semibold text-[#0B1B36]">{sec.titleEn}</span>
                <span className="text-slate-500">({sec.titleBn})</span>
              </label>

              <div className="flex items-center gap-1">
                <button type="button" onClick={() => moveSection(idx, -1)} className="p-1.5 hover:bg-slate-100 rounded">
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
                <button type="button" onClick={() => moveSection(idx, 1)} className="p-1.5 hover:bg-slate-100 rounded">
                  <ArrowDown className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // SEO + Legal Pages
  if (mode === 'seo') {
    const legalPages = form.legalPages || DEFAULT_LEGAL_PAGES;
    const activeLegal: LegalPageContent = legalPages[selectedLegalKey];

    return (
      <form onSubmit={handleSaveSettings} className="space-y-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-[#0B1B36]">SEO Defaults & GA4 Analytics</h2>
            <button
              type="submit"
              disabled={saving || !isSuperAdmin}
              className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] text-white rounded flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Save SEO & Legal</span>
            </button>
          </div>
          {savedNotice && (
            <div className="flex items-center gap-1.5 text-xs text-emerald-700 font-medium">
              <CheckCircle2 className="w-4 h-4" /> {savedNotice}
            </div>
          )}
          {errorMsg && <div className="text-xs text-red-700 font-medium break-words">{errorMsg}</div>}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Default SEO Title</label>
              <input
                type="text"
                value={form.seoTitleDefault || ''}
                onChange={(e) => setForm({ ...form, seoTitleDefault: e.target.value })}
                className="w-full px-3 py-2 border border-slate-300 rounded"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">GA4 Measurement ID (G-XXXX)</label>
              <input
                type="text"
                value={form.ga4MeasurementId || ''}
                onChange={(e) => setForm({ ...form, ga4MeasurementId: e.target.value })}
                placeholder="G-XXXXXXXXXX"
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded"
              />
            </div>
          </div>
          <div className="text-xs">
            <label className="block font-semibold text-slate-700 mb-1">Default Meta Description</label>
            <textarea
              rows={2}
              value={form.seoDescriptionDefault || ''}
              onChange={(e) => setForm({ ...form, seoDescriptionDefault: e.target.value })}
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
        </div>

        {/* Editable Legal Pages */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h3 className="text-sm font-bold text-[#0B1B36]">Editable Legal & Policy Pages</h3>
          <div className="flex flex-wrap gap-1.5">
            {LEGAL_KEYS.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setSelectedLegalKey(item.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded ${
                  selectedLegalKey === item.key
                    ? 'bg-[#0B1B36] text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Title (Bengali)</label>
              <input
                type="text"
                value={activeLegal.titleBn}
                onChange={(e) =>
                  setForm({
                    ...form,
                    legalPages: {
                      ...legalPages,
                      [selectedLegalKey]: { ...activeLegal, titleBn: e.target.value },
                    },
                  })
                }
                className="w-full px-3 py-2 border border-slate-300 rounded"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Title (English)</label>
              <input
                type="text"
                value={activeLegal.titleEn}
                onChange={(e) =>
                  setForm({
                    ...form,
                    legalPages: {
                      ...legalPages,
                      [selectedLegalKey]: { ...activeLegal, titleEn: e.target.value },
                    },
                  })
                }
                className="w-full px-3 py-2 border border-slate-300 rounded"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Content (Bengali HTML)</label>
              <textarea
                rows={5}
                value={activeLegal.bodyBn}
                onChange={(e) =>
                  setForm({
                    ...form,
                    legalPages: {
                      ...legalPages,
                      [selectedLegalKey]: { ...activeLegal, bodyBn: e.target.value },
                    },
                  })
                }
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Content (English HTML)</label>
              <textarea
                rows={5}
                value={activeLegal.bodyEn}
                onChange={(e) =>
                  setForm({
                    ...form,
                    legalPages: {
                      ...legalPages,
                      [selectedLegalKey]: { ...activeLegal, bodyEn: e.target.value },
                    },
                  })
                }
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded"
              />
            </div>
          </div>
        </div>
      </form>
    );
  }

  // General & Language Settings
  return (
    <form onSubmit={handleSaveSettings} className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-bold text-[#0B1B36]">
            {mode === 'language' ? 'Language & Regional Settings' : 'General Website Settings'}
          </h2>
          <p className="text-xs text-slate-500">
            Configure brand identity, contact details, default language, and maintenance mode.
          </p>
        </div>
        <button
          type="submit"
          disabled={saving || !isSuperAdmin}
          className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] text-white rounded flex items-center gap-1.5"
        >
          <Save className="w-3.5 h-3.5" />
          <span>{saving ? 'Saving...' : 'Save Settings'}</span>
        </button>
      </div>

      {savedNotice && <div className="text-xs text-emerald-700 font-medium">{savedNotice}</div>}
      {errorMsg && <div className="text-xs text-red-700 font-medium break-words">{errorMsg}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Brand Name (Bengali)</label>
          <input
            type="text"
            value={form.brandNameBn}
            onChange={(e) => setForm({ ...form, brandNameBn: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Brand Name (English / Configurable)</label>
          <input
            type="text"
            value={form.brandNameEn}
            onChange={(e) => setForm({ ...form, brandNameEn: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Tagline (Bengali)</label>
          <input
            type="text"
            value={form.taglineBn || ''}
            onChange={(e) => setForm({ ...form, taglineBn: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Tagline (English)</label>
          <input
            type="text"
            value={form.taglineEn || ''}
            onChange={(e) => setForm({ ...form, taglineEn: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Logo URL</label>
          <input
            type="text"
            value={form.logoUrl || ''}
            onChange={(e) => setForm({ ...form, logoUrl: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Contact Email</label>
          <input
            type="email"
            value={form.contactEmail || ''}
            onChange={(e) => setForm({ ...form, contactEmail: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Contact Phone</label>
          <input
            type="text"
            value={form.contactPhone || ''}
            onChange={(e) => setForm({ ...form, contactPhone: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Office Address</label>
          <input
            type="text"
            value={form.officeAddress || ''}
            onChange={(e) => setForm({ ...form, officeAddress: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Default Portal Language</label>
          <select
            value={form.defaultLanguage}
            onChange={(e) => setForm({ ...form, defaultLanguage: e.target.value as 'bn' | 'en' })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          >
            <option value="bn">Bengali (বাংলা)</option>
            <option value="en">English</option>
          </select>
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Timezone</label>
          <input
            type="text"
            value={form.timezone || 'Asia/Dhaka'}
            onChange={(e) => setForm({ ...form, timezone: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded"
          />
        </div>
      </div>

      {/* Social Media Links for Public Corner Folders */}
      <div className="pt-4 border-t border-slate-200 space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#0B1B36]">
            Social Channels (YouTube, Facebook &amp; LinkedIn)
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            এখানে দেওয়া লিংকগুলো পাবলিক পেইজের কোনায় ছোট ফোল্ডার আকারে দেখাবে। কোনোটি বন্ধ রাখতে চাইলে ঘরটি খালি রেখে Save দিন।
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div>
            <label className="flex items-center gap-1.5 font-semibold text-slate-700 mb-1">
              <Youtube className="w-3.5 h-3.5 text-red-600" />
              <span>YouTube Channel Link</span>
            </label>
            <input
              type="url"
              value={form.socialLinks?.youtube || ''}
              onChange={(e) =>
                setForm({
                  ...form,
                  socialLinks: { ...(form.socialLinks || {}), youtube: e.target.value },
                })
              }
              placeholder="https://www.youtube.com/@somoyreport"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
          <div>
            <label className="flex items-center gap-1.5 font-semibold text-slate-700 mb-1">
              <Facebook className="w-3.5 h-3.5 text-blue-600" />
              <span>Facebook Page Link</span>
            </label>
            <input
              type="url"
              value={form.socialLinks?.facebook || ''}
              onChange={(e) =>
                setForm({
                  ...form,
                  socialLinks: { ...(form.socialLinks || {}), facebook: e.target.value },
                })
              }
              placeholder="https://www.facebook.com/somoyreport"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
          <div>
            <label className="flex items-center gap-1.5 font-semibold text-slate-700 mb-1">
              <Linkedin className="w-3.5 h-3.5 text-sky-700" />
              <span>LinkedIn Account Link</span>
            </label>
            <input
              type="url"
              value={form.socialLinks?.linkedin || ''}
              onChange={(e) =>
                setForm({
                  ...form,
                  socialLinks: { ...(form.socialLinks || {}), linkedin: e.target.value },
                })
              }
              placeholder="https://www.linkedin.com/company/somoyreport"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
        </div>
      </div>
    </form>
  );
}
