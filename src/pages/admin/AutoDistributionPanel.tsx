import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileJson,
  Globe,
  KeyRound,
  RefreshCw,
  Rss,
  Save,
  Search,
  Send,
  Share2,
  Sparkles,
  Zap,
} from 'lucide-react';
import { usePortal } from '../../context/PortalContext';
import { triggerAutoDistribution, type DistributionChannelResult } from '../../lib/autoDistribute';
import { auth, db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { resolvePublicOrigin } from '../../lib/publicUrl';
import { DEFAULT_HOMEPAGE_SECTIONS, DEFAULT_LEGAL_PAGES } from '../../lib/seedData';
import type { Article, DistributionConfig } from '../../types/news';

interface AutoDistributionPanelProps {
  articles: Article[];
}

interface ServerLogEntry {
  id: string;
  at: string;
  articleUrl: string;
  headline: string;
  results: DistributionChannelResult[];
}

function generateRandomHexKey(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function extractGscToken(rawInput: string): string {
  const trimmed = rawInput.trim();
  const metaMatch = trimmed.match(/content\s*=\s*["']([^"']+)["']/i);
  if (metaMatch && metaMatch[1]) {
    return metaMatch[1].trim().slice(0, 160);
  }
  return trimmed.slice(0, 160);
}

function parseServiceAccountEmail(rawJson: string): { valid: boolean; email: string; error?: string } {
  const trimmed = rawJson.trim();
  if (!trimmed) return { valid: false, email: '' };
  try {
    const parsed = JSON.parse(trimmed) as { client_email?: string; private_key?: string };
    const email = (parsed.client_email || '').trim();
    const key = (parsed.private_key || '').trim();
    if (!email || !key.includes('PRIVATE KEY')) {
      return {
        valid: false,
        email: '',
        error: 'JSON ফাইলে client_email অথবা private_key পাওয়া যায়নি।',
      };
    }
    return { valid: true, email };
  } catch {
    return { valid: false, email: '', error: 'সঠিক Google Service Account JSON নয়।' };
  }
}

export function AutoDistributionPanel({ articles }: AutoDistributionPanelProps) {
  const { user, settings, isSuperAdmin, refreshPortalData } = usePortal();
  const origin = resolvePublicOrigin();

  const [autoIndexOnPublish, setAutoIndexOnPublish] = useState(true);
  const [autoWebSubOnPublish, setAutoWebSubOnPublish] = useState(true);
  const [autoSocialWebhookOnPublish, setAutoSocialWebhookOnPublish] = useState(true);
  const [indexNowKey, setIndexNowKey] = useState('');
  const [googleServiceAccountJson, setGoogleServiceAccountJson] = useState('');
  const [googleSiteVerification, setGoogleSiteVerification] = useState(
    settings.googleSiteVerification || ''
  );
  const [telegramBotToken, setTelegramBotToken] = useState('');
  const [telegramChatId, setTelegramChatId] = useState('');
  const [facebookPageId, setFacebookPageId] = useState('');
  const [facebookPageAccessToken, setFacebookPageAccessToken] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');

  const [loadingConfig, setLoadingConfig] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savingGsc, setSavingGsc] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [testing, setTesting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastResults, setLastResults] = useState<DistributionChannelResult[]>([]);
  const [logs, setLogs] = useState<ServerLogEntry[]>([]);

  useEffect(() => {
    setGoogleSiteVerification(settings.googleSiteVerification || '');
  }, [settings.googleSiteVerification]);

  const parsedSa = useMemo(
    () => parseServiceAccountEmail(googleServiceAccountJson),
    [googleServiceAccountJson]
  );

  const loadConfigAndLogs = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const snap = await getDoc(doc(db, 'distribution_secrets', 'default')).catch(() => null);
      if (snap && snap.exists()) {
        const d = snap.data() as Partial<DistributionConfig>;
        setAutoIndexOnPublish(d.autoIndexOnPublish ?? true);
        setAutoWebSubOnPublish(d.autoWebSubOnPublish ?? true);
        setAutoSocialWebhookOnPublish(d.autoSocialWebhookOnPublish ?? true);
        setIndexNowKey(d.indexNowKey || '');
        setGoogleServiceAccountJson(d.googleServiceAccountJson || '');
        setTelegramBotToken(d.telegramBotToken || '');
        setTelegramChatId(d.telegramChatId || '');
        setFacebookPageId(d.facebookPageId || '');
        setFacebookPageAccessToken(d.facebookPageAccessToken || '');
        setWebhookUrl(d.webhookUrl || '');
      }
      const token = await auth.currentUser?.getIdToken().catch(() => '');
      if (token) {
        const logResp = await fetch('/api/distribution/logs', {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);
        if (logResp && logResp.ok) {
          const data = (await logResp.json()) as { logs?: ServerLogEntry[] };
          if (Array.isArray(data.logs)) setLogs(data.logs);
        }
      }
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    void loadConfigAndLogs();
  }, [loadConfigAndLogs]);

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // ignore
    }
  };

  const handleSaveGscVerification = async () => {
    if (!user || !isSuperAdmin) return;
    setSavingGsc(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const cleanedToken = extractGscToken(googleSiteVerification);
      setGoogleSiteVerification(cleanedToken);
      const settingsRef = doc(db, 'settings', 'portal_config');
      const snap = await getDoc(settingsRef).catch(() => null);
      const existingData = snap && snap.exists() ? (snap.data() as Record<string, unknown>) : {};

      await setDoc(settingsRef, {
        brandNameBn: (existingData.brandNameBn as string) || settings.brandNameBn || 'সময় রিপোর্ট',
        brandNameEn: (existingData.brandNameEn as string) || settings.brandNameEn || 'SOMOY REPORT',
        taglineBn: (existingData.taglineBn as string) ?? settings.taglineBn ?? '',
        taglineEn: (existingData.taglineEn as string) ?? settings.taglineEn ?? '',
        logoUrl: (existingData.logoUrl as string) ?? settings.logoUrl ?? '',
        faviconUrl: (existingData.faviconUrl as string) ?? settings.faviconUrl ?? '',
        contactEmail: (existingData.contactEmail as string) ?? settings.contactEmail ?? '',
        contactPhone: (existingData.contactPhone as string) ?? settings.contactPhone ?? '',
        officeAddress: (existingData.officeAddress as string) ?? settings.officeAddress ?? '',
        socialLinks: existingData.socialLinks || settings.socialLinks || {},
        defaultLanguage: (existingData.defaultLanguage as string) || settings.defaultLanguage || 'bn',
        timezone: (existingData.timezone as string) || settings.timezone || 'Asia/Dhaka',
        dateFormat: (existingData.dateFormat as string) || settings.dateFormat || 'DD MMM YYYY',
        maintenanceMode: Boolean(existingData.maintenanceMode ?? false),
        ga4MeasurementId: (existingData.ga4MeasurementId as string) ?? settings.ga4MeasurementId ?? '',
        seoTitleDefault: (existingData.seoTitleDefault as string) ?? settings.seoTitleDefault ?? '',
        seoDescriptionDefault:
          (existingData.seoDescriptionDefault as string) ?? settings.seoDescriptionDefault ?? '',
        googleSiteVerification: cleanedToken,
        homepageSections:
          existingData.homepageSections || settings.homepageSections || DEFAULT_HOMEPAGE_SECTIONS,
        legalPages: existingData.legalPages || settings.legalPages || DEFAULT_LEGAL_PAGES,
        updatedAt: serverTimestamp(),
      });

      // Immediately refresh server cache so Googlebot sees meta tag without waiting 60s
      const idToken = await auth.currentUser?.getIdToken().catch(() => '');
      if (idToken) {
        await fetch('/api/distribution/ping-search', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            indexNowKey: indexNowKey.trim(),
            googleSiteVerification: cleanedToken,
          }),
        }).catch(() => {});
      }

      await refreshPortalData();
      setNotice(
        cleanedToken
          ? 'Google Search Console ভেরিফিকেশন কোড সফলভাবে পোর্টালের <head>-এ যুক্ত হয়েছে!'
          : 'Google Search Console ভেরিফিকেশন কোড আপডেট হয়েছে।'
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'settings/portal_config');
      } catch (formatted) {
        setErrorMsg(formatted instanceof Error ? formatted.message : 'Save failed.');
      }
    } finally {
      setSavingGsc(false);
    }
  };

  const handleServiceAccountFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    try {
      const text = await file.text();
      if (text.length > 7900) {
        setErrorMsg('JSON ফাইলটি খুব বড় (৮০০০ অক্ষরের মধ্যে হতে হবে)।');
        return;
      }
      const parsed = parseServiceAccountEmail(text);
      if (!parsed.valid) {
        setErrorMsg(parsed.error || 'সঠিক Service Account JSON ফাইল নির্বাচন করুন।');
        return;
      }
      // Store compact JSON to save space cleanly
      const compact = JSON.stringify(JSON.parse(text));
      setGoogleServiceAccountJson(compact.slice(0, 8000));
      setNotice(`Service Account লোড হয়েছে (${parsed.email}) — এখন নিচের "সেভ করুন" বাটনে ক্লিক করুন।`);
    } catch {
      setErrorMsg('JSON ফাইলটি পড়া যায়নি।');
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveConfig = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!user || !isSuperAdmin) return;
    setSaving(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      let compactSa = googleServiceAccountJson.trim();
      if (compactSa) {
        const check = parseServiceAccountEmail(compactSa);
        if (!check.valid) {
          setErrorMsg(check.error || 'Google Service Account JSON সঠিক নয়।');
          setSaving(false);
          return;
        }
        compactSa = JSON.stringify(JSON.parse(compactSa));
        if (compactSa.length > 8000) {
          setErrorMsg('Service Account JSON ৮০০০ অক্ষরের বেশি হতে পারবে না।');
          setSaving(false);
          return;
        }
      }

      await setDoc(doc(db, 'distribution_secrets', 'default'), {
        autoIndexOnPublish,
        autoWebSubOnPublish,
        autoSocialWebhookOnPublish,
        indexNowKey: indexNowKey.trim().slice(0, 128),
        googleServiceAccountJson: compactSa.slice(0, 8000),
        telegramBotToken: telegramBotToken.trim().slice(0, 256),
        telegramChatId: telegramChatId.trim().slice(0, 128),
        facebookPageId: facebookPageId.trim().slice(0, 128),
        facebookPageAccessToken: facebookPageAccessToken.trim().slice(0, 512),
        webhookUrl: webhookUrl.trim().slice(0, 1000),
        updatedBy: user.uid,
        updatedAt: serverTimestamp(),
      });
      setGoogleServiceAccountJson(compactSa);
      setNotice('অটো-পাবলিশ ও Google Instant Indexing সেটিংস নিরাপদভাবে সংরক্ষিত হয়েছে।');
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'distribution_secrets/default');
      } catch (formatted) {
        setErrorMsg(formatted instanceof Error ? formatted.message : 'Save failed.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handlePingSearchEngines = async () => {
    setPinging(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('অ্যাডমিন সেশন পাওয়া যায়নি।');
      const resp = await fetch('/api/distribution/ping-search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          indexNowKey: indexNowKey.trim(),
          googleServiceAccountJson: googleServiceAccountJson.trim(),
          googleSiteVerification: extractGscToken(googleSiteVerification),
        }),
      });
      const json = (await resp.json()) as { results?: DistributionChannelResult[]; error?: string };
      if (!resp.ok) throw new Error(json.error || 'Ping failed');
      setLastResults(json.results || []);
      setNotice('Google, Search Engine ও RSS Hub-এ তাৎক্ষণিক পিং পাঠানো হয়েছে।');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'পিং করতে সমস্যা হয়েছে।');
    } finally {
      setPinging(false);
    }
  };

  const handleTestLatestArticle = async () => {
    const latestPub = articles.find((a) => a.status === 'published');
    if (!latestPub) {
      setErrorMsg('টেস্ট করার জন্য অন্তত একটি Published সংবাদ থাকতে হবে।');
      return;
    }
    setTesting(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await triggerAutoDistribution(
        {
          id: latestPub.id,
          slug: latestPub.slug,
          headlineBn: latestPub.headlineBn,
          headlineEn: latestPub.headlineEn,
          summaryBn: latestPub.summaryBn,
          summaryEn: latestPub.summaryEn,
          contentBn: latestPub.contentBn,
          contentEn: latestPub.contentEn,
          featuredImage: latestPub.featuredImage,
          categorySlug: latestPub.categorySlug,
          authorName: latestPub.authorName,
          tags: latestPub.tags,
        },
        {
          autoIndexOnPublish,
          autoWebSubOnPublish,
          autoSocialWebhookOnPublish,
          indexNowKey: indexNowKey.trim(),
          googleServiceAccountJson: googleServiceAccountJson.trim(),
          telegramBotToken: telegramBotToken.trim(),
          telegramChatId: telegramChatId.trim(),
          facebookPageId: facebookPageId.trim(),
          facebookPageAccessToken: facebookPageAccessToken.trim(),
          webhookUrl: webhookUrl.trim(),
        }
      );
      setLastResults(res.results);
      setNotice(
        `সর্বশেষ সংবাদ (${latestPub.headlineBn || latestPub.headlineEn}) Google ও অটো-ডিস্ট্রিবিউশনে পাঠানো হয়েছে।`
      );
      await loadConfigAndLogs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'টেস্ট ব্যর্থ হয়েছে।');
    } finally {
      setTesting(false);
    }
  };

  const feedEndpoints = [
    {
      id: 'news_sitemap',
      label: 'Google News Sitemap (৪৮ ঘণ্টার তাজা খবর - Google News)',
      url: `${origin}/news-sitemap.xml`,
    },
    {
      id: 'rss',
      label: 'লাইভ Full-Body RSS 2.0 ফিড (Google Discover & Publisher Center)',
      url: `${origin}/rss.xml`,
    },
    {
      id: 'sitemap',
      label: 'মূল Website Sitemap (Google Search Console)',
      url: `${origin}/sitemap.xml`,
    },
  ];

  return (
    <div className="space-y-6">
      {/* Live Automatic Google Indexing Status */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#0B1B36] flex items-center gap-2">
              <Zap className="w-4 h-4 text-[#B91C1C]" />
              <span>Google Auto-Publish, Google News ও Discover ইঞ্জিন</span>
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              নিউজ পাবলিশ (ড্রাফট, এআই ডেস্ক বা স্লাইডার) করার সাথে সাথেই সার্ভার-রেন্ডার্ড <span className="font-mono">NewsArticle</span> ডাটা, <span className="font-mono">/news-sitemap.xml</span>, <span className="font-mono">/rss.xml</span> এবং Google-এ ইনস্ট্যান্ট পিং চলে যাবে।
            </p>
          </div>
          <button
            type="button"
            disabled={pinging}
            onClick={() => void handlePingSearchEngines()}
            className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] hover:bg-slate-800 text-white rounded inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${pinging ? 'animate-spin' : ''}`} />
            <span>{pinging ? 'পিং চলছে...' : 'এখনই Google / Search পিং করুন'}</span>
          </button>
        </div>

        {/* Readiness Checklist */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
          <div className="p-3 rounded border border-emerald-200 bg-emerald-50/70">
            <div className="font-bold text-emerald-900 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <span>SSR HTML &amp; NewsArticle</span>
            </div>
            <p className="text-[11px] text-emerald-800 mt-1">
              গুগল বট প্রতিটি সংবাদের পুরো টেক্সট, Canonical ও বড় ছবি সরাসরি পায়।
            </p>
          </div>

          <div className="p-3 rounded border border-emerald-200 bg-emerald-50/70">
            <div className="font-bold text-emerald-900 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <span>Google WebSub Auto-Ping</span>
            </div>
            <p className="text-[11px] text-emerald-800 mt-1">
              পাবলিশ করার সাথে সাথে Google RSS Hub-এ নতুন খবরের নোটিশ যায়।
            </p>
          </div>

          <div className="p-3 rounded border border-emerald-200 bg-emerald-50/70">
            <div className="font-bold text-emerald-900 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <span>News Sitemap + IndexNow</span>
            </div>
            <p className="text-[11px] text-emerald-800 mt-1">
              সার্চ ইঞ্জিন ক্রলার ৪৮ ঘণ্টার তাজা খবর ও পুরো বডি RSS ফিড থেকে পায়।
            </p>
          </div>

          <div
            className={`p-3 rounded border ${
              parsedSa.valid
                ? 'border-emerald-200 bg-emerald-50/70'
                : 'border-amber-200 bg-amber-50/70'
            }`}
          >
            <div
              className={`font-bold flex items-center gap-1.5 ${
                parsedSa.valid ? 'text-emerald-900' : 'text-amber-900'
              }`}
            >
              {parsedSa.valid ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              ) : (
                <KeyRound className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              )}
              <span>Google Indexing API</span>
            </div>
            <p className={`text-[11px] mt-1 ${parsedSa.valid ? 'text-emerald-800' : 'text-amber-800'}`}>
              {parsedSa.valid
                ? 'সক্রিয় — নিউজ পাবলিশের ১ সেকেন্ডে Google-এ সরাসরি সাবমিট হবে।'
                : '১-সেকেন্ড সরাসরি ইনডেক্সের জন্য নিচে Service Account JSON দিন।'}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {feedEndpoints.map((item) => (
            <div key={item.id} className="p-3 bg-slate-50 border border-slate-200 rounded space-y-2">
              <div className="text-[11px] font-semibold text-slate-700 flex items-center gap-1">
                <Rss className="w-3 h-3 text-[#B91C1C] shrink-0" />
                <span>{item.label}</span>
              </div>
              <div className="text-[11px] font-mono text-[#0B1B36] truncate bg-white px-2 py-1.5 border border-slate-200 rounded">
                {item.url}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyText(item.id, item.url)}
                  className="px-2.5 py-1 text-[11px] font-semibold bg-white border border-slate-300 rounded hover:border-[#0B1B36] inline-flex items-center gap-1"
                >
                  {copiedId === item.id ? (
                    <Check className="w-3 h-3 text-emerald-600" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  <span>{copiedId === item.id ? 'কপি হয়েছে' : 'লিংক কপি'}</span>
                </button>
                <a
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-2.5 py-1 text-[11px] font-medium text-[#B91C1C] hover:underline inline-flex items-center gap-1"
                >
                  <span>খুলুন</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          ))}
        </div>

        {/* Google Search Console Verification Bar */}
        <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-bold text-[#0B1B36]">
            <Search className="w-4 h-4 text-[#B91C1C]" />
            <span>১. Google Search Console ডোমেইন ভেরিফিকেশন ট্যাগ (HTML Meta Tag)</span>
          </div>
          <p className="text-[11px] text-slate-600">
            <span className="font-mono">search.google.com/search-console</span> থেকে পাওয়া HTML meta tag অথবা <span className="font-mono">content="..."</span> কোডটি এখানে পেস্ট করে সেভ করুন (অটোমেটিক ওয়েবসাইটের হেডারে যুক্ত হবে):
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={googleSiteVerification}
              onChange={(e) => setGoogleSiteVerification(e.target.value)}
              placeholder='<meta name="google-site-verification" content="abc123..." /> অথবা কোডটি দিন'
              className="flex-1 px-3 py-2 border border-slate-300 rounded bg-white font-mono text-xs"
              disabled={!isSuperAdmin}
            />
            {isSuperAdmin && (
              <button
                type="button"
                disabled={savingGsc}
                onClick={() => void handleSaveGscVerification()}
                className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] hover:bg-slate-800 text-white rounded inline-flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingGsc ? 'সেভ হচ্ছে...' : 'ভেরিফিকেশন কোড সেভ'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-800">
          {errorMsg}
        </div>
      )}

      {lastResults.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="text-xs font-bold text-[#0B1B36]">সর্বশেষ অটো-পাবলিশ ফলাফল:</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {lastResults.map((r, i) => (
              <div
                key={`${r.channel}-${i}`}
                className={`p-2.5 rounded border text-xs flex items-center justify-between gap-2 ${
                  r.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                <span className="font-semibold truncate">{r.channel}</span>
                <span className="font-mono text-[11px] shrink-0">{r.detail}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Auto-Distribution & Google Indexing API Credentials Form */}
      <form onSubmit={handleSaveConfig} className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <h3 className="text-sm font-bold text-[#0B1B36] flex items-center gap-2">
              <Share2 className="w-4 h-4 text-[#B91C1C]" />
              <span>সংবাদ পাবলিশ হওয়ার সাথে সাথে Google ও সোশ্যাল মিডিয়া অটো-শেয়ার</span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              এখানে দেওয়া টোকেন ও Google Indexing কী শুধু সুপার অ্যাডমিন নিয়ন্ত্রণ করতে পারবেন। এডিটর বা যেকোনো অ্যাডমিন নিউজ পাবলিশ করলেই এগুলো স্বয়ংক্রিয়ভাবে কাজ করবে।
            </p>
          </div>
          {loadingConfig && <span className="text-xs text-slate-400">Loading config...</span>}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <label className="p-3 border border-slate-200 rounded flex items-start gap-2.5 cursor-pointer hover:bg-slate-50">
            <input
              type="checkbox"
              checked={autoWebSubOnPublish}
              onChange={(e) => setAutoWebSubOnPublish(e.target.checked)}
              className="mt-0.5 accent-[#B91C1C]"
            />
            <div>
              <div className="font-semibold text-[#0B1B36]">Google WebSub Auto-Ping</div>
              <div className="text-[11px] text-slate-500">পাবলিশ করলেই Google RSS Hub-এ জানান দেবে।</div>
            </div>
          </label>

          <label className="p-3 border border-slate-200 rounded flex items-start gap-2.5 cursor-pointer hover:bg-slate-50">
            <input
              type="checkbox"
              checked={autoIndexOnPublish}
              onChange={(e) => setAutoIndexOnPublish(e.target.checked)}
              className="mt-0.5 accent-[#B91C1C]"
            />
            <div>
              <div className="font-semibold text-[#0B1B36]">Google Indexing API + IndexNow</div>
              <div className="text-[11px] text-slate-500">Google, Bing, DuckDuckGo-তে ১ সেকেন্ডে সাবমিট।</div>
            </div>
          </label>

          <label className="p-3 border border-slate-200 rounded flex items-start gap-2.5 cursor-pointer hover:bg-slate-50">
            <input
              type="checkbox"
              checked={autoSocialWebhookOnPublish}
              onChange={(e) => setAutoSocialWebhookOnPublish(e.target.checked)}
              className="mt-0.5 accent-[#B91C1C]"
            />
            <div>
              <div className="font-semibold text-[#0B1B36]">Social / Webhook Auto-Share</div>
              <div className="text-[11px] text-slate-500">Telegram, Facebook ও Webhook-এ অটো-পোস্ট।</div>
            </div>
          </label>
        </div>

        {/* Google Indexing API Service Account Box */}
        <div className="p-4 bg-blue-50/60 border border-blue-200 rounded-md space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold text-[#0B1B36] flex items-center gap-1.5">
              <Globe className="w-4 h-4 text-blue-700" />
              <span>২. Google Indexing API (১ সেকেন্ডে সরাসরি Google Search-এ ইনডেক্সিং)</span>
            </div>
            {isSuperAdmin && (
              <label className="cursor-pointer px-3 py-1.5 text-[11px] font-semibold bg-white border border-blue-300 text-blue-900 rounded hover:bg-blue-50 inline-flex items-center gap-1.5">
                <FileJson className="w-3.5 h-3.5" />
                <span>Service Account (.json) ফাইল আপলোড</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={handleServiceAccountFileUpload}
                  className="sr-only"
                />
              </label>
            )}
          </div>

          <ol className="list-decimal list-inside space-y-1 text-[11px] text-slate-700 leading-relaxed">
            <li>
              <strong>Google Cloud Console:</strong> <span className="font-mono">Web Search Indexing API</span> চালু করুন এবং একটি Service Account তৈরি করে তার <strong>JSON Key</strong> ডাউনলোড করুন।
            </li>
            <li>
              <strong>Google Search Console:</strong> Settings → Users &amp; permissions → ওই Service Account-এর ইমেইলটি <strong>Owner</strong> হিসেবে যুক্ত করুন।
            </li>
            <li>
              নিচের বক্সে JSON ফাইলটি আপলোড বা পেস্ট করে সেভ করলেই প্রতিটি নিউজ পাবলিশের সাথে সাথে Google-এ সরাসরি সাবমিট হবে।
            </li>
          </ol>

          <textarea
            rows={3}
            value={googleServiceAccountJson}
            onChange={(e) => setGoogleServiceAccountJson(e.target.value)}
            placeholder='{"type": "service_account", "client_email": "...", "private_key": "-----BEGIN PRIVATE KEY-----..."}'
            className="w-full px-3 py-2 border border-blue-200 rounded bg-white font-mono text-[11px]"
            disabled={!isSuperAdmin}
          />

          {parsedSa.valid && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-emerald-200 rounded px-3 py-2 text-[11px]">
              <div className="text-emerald-900">
                <span className="font-semibold">Detected Service Account:</span>{' '}
                <span className="font-mono">{parsedSa.email}</span>
              </div>
              <button
                type="button"
                onClick={() => void copyText('sa-email', parsedSa.email)}
                className="px-2.5 py-1 text-[10px] font-semibold border border-emerald-300 rounded hover:bg-emerald-50 inline-flex items-center gap-1"
              >
                {copiedId === 'sa-email' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedId === 'sa-email' ? 'Copied' : 'Copy Email for GSC'}</span>
              </button>
            </div>
          )}
          {parsedSa.error && <div className="text-[11px] text-red-700 font-medium">{parsedSa.error}</div>}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              IndexNow API Key (Bing / Yandex / DuckDuckGo)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={indexNowKey}
                onChange={(e) => setIndexNowKey(e.target.value)}
                placeholder="স্বয়ংক্রিয়ভাবে সার্ভার তৈরি করে (বা নিজের কী দিন)"
                className="flex-1 px-3 py-2 border border-slate-300 rounded font-mono text-xs"
              />
              <button
                type="button"
                onClick={() => setIndexNowKey(generateRandomHexKey())}
                className="px-3 py-2 text-xs font-semibold border border-slate-300 rounded hover:bg-slate-50 inline-flex items-center gap-1 shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Generate</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              Key ফাইল: <span className="font-mono">{origin}/indexnow-key.txt</span>
            </p>
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Zapier / Make / n8n / IFTTT Webhook URL (এক ক্লিকে বহু লিংকে অটো-শেয়ার)
            </label>
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://hook.eu2.make.com/... বা https://hooks.zapier.com/..."
              className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
            />
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Telegram Bot Token (ঐচ্ছিক)
            </label>
            <input
              type="password"
              value={telegramBotToken}
              onChange={(e) => setTelegramBotToken(e.target.value)}
              placeholder="123456789:AAH..."
              className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
            />
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Telegram Channel ID বা @Username
            </label>
            <input
              type="text"
              value={telegramChatId}
              onChange={(e) => setTelegramChatId(e.target.value)}
              placeholder="@somoyreport বা -1001234567890"
              className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
            />
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Facebook Page ID (ঐচ্ছিক)
            </label>
            <input
              type="text"
              value={facebookPageId}
              onChange={(e) => setFacebookPageId(e.target.value)}
              placeholder="Facebook Page Numeric ID"
              className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
            />
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Facebook Page Access Token
            </label>
            <input
              type="password"
              value={facebookPageAccessToken}
              onChange={(e) => setFacebookPageAccessToken(e.target.value)}
              placeholder="EAAG..."
              className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          {isSuperAdmin && (
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] hover:bg-slate-800 text-white rounded inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'সংরক্ষণ হচ্ছে...' : 'অটো-পাবলিশ সেটিংস সেভ করুন'}</span>
            </button>
          )}
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestLatestArticle()}
            className="px-4 py-2 text-xs font-semibold border border-[#B91C1C] text-[#B91C1C] hover:bg-red-50 rounded inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{testing ? 'পাঠানো হচ্ছে...' : 'সর্বশেষ সংবাদ দিয়ে এখনই টেস্ট করুন'}</span>
          </button>
        </div>
      </form>

      {/* Delivery Logs */}
      {logs.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <h3 className="text-xs font-bold text-[#0B1B36]">সাম্প্রতিক অটো-শেয়ার ও ইনডেক্সিং লগ</h3>
          <div className="divide-y divide-slate-100 text-xs">
            {logs.slice(0, 8).map((entry) => (
              <div key={entry.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-[#0B1B36] truncate">{entry.headline}</div>
                  <div className="text-[11px] text-slate-400 truncate">{entry.articleUrl}</div>
                </div>
                <div className="flex flex-wrap gap-1.5 shrink-0">
                  {entry.results.map((r, idx) => (
                    <span
                      key={idx}
                      className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                        r.ok ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {r.channel}: {r.detail}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
