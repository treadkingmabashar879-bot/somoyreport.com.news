import React, { useCallback, useEffect, useState } from 'react';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Globe,
  RefreshCw,
  Rss,
  Save,
  Send,
  Share2,
  Sparkles,
} from 'lucide-react';
import { usePortal } from '../../context/PortalContext';
import { triggerAutoDistribution, type DistributionChannelResult } from '../../lib/autoDistribute';
import { auth, db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { resolvePublicOrigin } from '../../lib/publicUrl';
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

export function AutoDistributionPanel({ articles }: AutoDistributionPanelProps) {
  const { user, isSuperAdmin } = usePortal();
  const origin = resolvePublicOrigin();

  const [autoIndexOnPublish, setAutoIndexOnPublish] = useState(true);
  const [autoWebSubOnPublish, setAutoWebSubOnPublish] = useState(true);
  const [autoSocialWebhookOnPublish, setAutoSocialWebhookOnPublish] = useState(true);
  const [indexNowKey, setIndexNowKey] = useState('');
  const [telegramBotToken, setTelegramBotToken] = useState('');
  const [telegramChatId, setTelegramChatId] = useState('');
  const [facebookPageId, setFacebookPageId] = useState('');
  const [facebookPageAccessToken, setFacebookPageAccessToken] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');

  const [loadingConfig, setLoadingConfig] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [testing, setTesting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastResults, setLastResults] = useState<DistributionChannelResult[]>([]);
  const [logs, setLogs] = useState<ServerLogEntry[]>([]);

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

  const copyFeedUrl = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // ignore
    }
  };

  const handleSaveConfig = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!user || !isSuperAdmin) return;
    setSaving(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      await setDoc(doc(db, 'distribution_secrets', 'default'), {
        autoIndexOnPublish,
        autoWebSubOnPublish,
        autoSocialWebhookOnPublish,
        indexNowKey: indexNowKey.trim().slice(0, 128),
        telegramBotToken: telegramBotToken.trim().slice(0, 256),
        telegramChatId: telegramChatId.trim().slice(0, 128),
        facebookPageId: facebookPageId.trim().slice(0, 128),
        facebookPageAccessToken: facebookPageAccessToken.trim().slice(0, 512),
        webhookUrl: webhookUrl.trim().slice(0, 1000),
        updatedBy: user.uid,
        updatedAt: serverTimestamp(),
      });
      setNotice('অটো-পাবলিশ ও গুগল ডিসকভার সেটিংস নিরাপদভাবে সংরক্ষিত হয়েছে।');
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
        body: JSON.stringify({ indexNowKey: indexNowKey.trim() }),
      });
      const json = (await resp.json()) as { results?: DistributionChannelResult[]; error?: string };
      if (!resp.ok) throw new Error(json.error || 'Ping failed');
      setLastResults(json.results || []);
      setNotice('সার্চ ইঞ্জিন (Google WebSub ও IndexNow)-এ সাইটম্যাপ/RSS পিং পাঠানো হয়েছে।');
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
          featuredImage: latestPub.featuredImage,
          categorySlug: latestPub.categorySlug,
        },
        {
          autoIndexOnPublish,
          autoWebSubOnPublish,
          autoSocialWebhookOnPublish,
          indexNowKey: indexNowKey.trim(),
          telegramBotToken: telegramBotToken.trim(),
          telegramChatId: telegramChatId.trim(),
          facebookPageId: facebookPageId.trim(),
          facebookPageAccessToken: facebookPageAccessToken.trim(),
          webhookUrl: webhookUrl.trim(),
        }
      );
      setLastResults(res.results);
      setNotice(
        `সর্বশেষ সংবাদ (${latestPub.headlineBn || latestPub.headlineEn}) অটো-ডিস্ট্রিবিউশন টেস্ট সম্পন্ন হয়েছে।`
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
      id: 'rss',
      label: 'লাইভ RSS 2.0 ফিড (Google Discover, Zapier, Make, dlvr.it)',
      url: `${origin}/rss.xml`,
    },
    {
      id: 'news_sitemap',
      label: 'Google News Sitemap (গুগল নিউজ ক্রলারের জন্য)',
      url: `${origin}/news-sitemap.xml`,
    },
    {
      id: 'sitemap',
      label: 'মূল Website Sitemap (Google Search Console)',
      url: `${origin}/sitemap.xml`,
    },
  ];

  return (
    <div className="space-y-6">
      {/* Live RSS & Google Discover Readiness */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#0B1B36] flex items-center gap-2">
              <Rss className="w-4 h-4 text-[#B91C1C]" />
              <span>Google Discover, Google News ও অটো-পাবলিশ ফিড</span>
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              আপনার পোর্টালে এখনই <span className="font-mono">max-image-preview:large</span>, <span className="font-mono">NewsArticle Schema</span> এবং লাইভ <span className="font-mono">/rss.xml</span> চালু আছে—যাতে মানুষ গুগল স্ক্রল করলেই (Google Discover &amp; Google News) আপনার খবর দেখতে পায়।
            </p>
          </div>
          <button
            type="button"
            disabled={pinging}
            onClick={() => void handlePingSearchEngines()}
            className="px-4 py-2 text-xs font-semibold bg-[#0B1B36] hover:bg-slate-800 text-white rounded inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${pinging ? 'animate-spin' : ''}`} />
            <span>{pinging ? 'পিং চলছে...' : 'এখনই Google / Search Engine পিং করুন'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {feedEndpoints.map((item) => (
            <div key={item.id} className="p-3 bg-slate-50 border border-slate-200 rounded space-y-2">
              <div className="text-[11px] font-semibold text-slate-700">{item.label}</div>
              <div className="text-[11px] font-mono text-[#0B1B36] truncate bg-white px-2 py-1.5 border border-slate-200 rounded">
                {item.url}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyFeedUrl(item.id, item.url)}
                  className="px-2.5 py-1 text-[11px] font-semibold bg-white border border-slate-300 rounded hover:border-[#0B1B36] inline-flex items-center gap-1"
                >
                  {copiedId === item.id ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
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

        {/* Google Discover / Search Console Setup Steps */}
        <div className="p-3.5 bg-blue-50/70 border border-blue-200 rounded text-xs text-slate-700 space-y-1.5">
          <div className="font-bold text-[#0B1B36] flex items-center gap-1.5">
            <Globe className="w-4 h-4 text-blue-700" />
            <span>গুগল ডিসকভার ও গুগল নিউজে (Scroll Feed) অটোমেটিক দেখানোর ২ মিনিটের সেটআপ:</span>
          </div>
          <ol className="list-decimal list-inside space-y-1 text-[11px] leading-relaxed">
            <li>
              <strong>Google Search Console:</strong> <span className="font-mono">search.google.com/search-console</span>-এ আপনার ডোমেইন ভেরিফাই করে Sitemaps ঘরে <span className="font-mono">sitemap.xml</span> এবং <span className="font-mono">news-sitemap.xml</span> যুক্ত করুন।
            </li>
            <li>
              <strong>Google Publisher Center:</strong> <span className="font-mono">publishercenter.google.com</span>-এ নতুন Publication তৈরি করে Content সেকশনে আপনার উপরের <span className="font-mono">rss.xml</span> লিংক দিন—তাহলেই নতুন পোস্ট গুগল নিউজ ও ডিসকভারে স্বয়ংক্রিয়ভাবে জমা হবে।
            </li>
            <li>
              <strong>উচ্চমানের ছবি:</strong> প্রতিটি সংবাদের জন্য অন্তত ১২০০px চওড়া পরিষ্কার ছবি ব্যবহার করলে Google Discover-এ বড় কার্ড আকারে বেশি পাঠকের কাছে পৌঁছাবে।
            </li>
          </ol>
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

      {/* Auto-Distribution Credentials Form */}
      <form onSubmit={handleSaveConfig} className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <h3 className="text-sm font-bold text-[#0B1B36] flex items-center gap-2">
              <Share2 className="w-4 h-4 text-[#B91C1C]" />
              <span>সংবাদ পাবলিশ হওয়ার সাথে সাথে অটো-শেয়ার ও ইনডেক্সিং</span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              এখানে দেওয়া টোকেন ও ওয়েবহুক শুধু সুপার অ্যাডমিন দেখতে পারবেন। সংবাদ পাবলিশ করলেই নিচের সক্রিয় চ্যানেলগুলোতে অটোমেটিক চলে যাবে।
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
              <div className="font-semibold text-[#0B1B36]">IndexNow Instant Search</div>
              <div className="text-[11px] text-slate-500">Bing/DuckDuckGo/Yandex-এ তাৎক্ষণিক ইনডেক্স।</div>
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

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              IndexNow API Key (সার্চ ইঞ্জিন তাৎক্ষণিক ইনডেক্সিং)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={indexNowKey}
                onChange={(e) => setIndexNowKey(e.target.value)}
                placeholder="32-character hex key"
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
              Key ভেরিফিকেশন ফাইল স্বয়ংক্রিয়ভাবে <span className="font-mono">{origin}/indexnow-key.txt</span>-এ তৈরি হবে।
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
