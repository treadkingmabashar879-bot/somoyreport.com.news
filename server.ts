import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

try {
  if (!process.env.VERCEL) {
    dotenv.config();
  }
} catch {
  // ignore dotenv errors in serverless runtime
}

const CURRENT_DIR =
  typeof __dirname !== 'undefined' && __dirname
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = (() => {
  const candidates = [
    path.basename(CURRENT_DIR) === 'dist' ? path.resolve(CURRENT_DIR, '..') : CURRENT_DIR,
    process.cwd(),
    path.resolve(CURRENT_DIR, '..'),
    CURRENT_DIR,
  ];
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'dist', 'index.html')) ||
      fs.existsSync(path.join(dir, 'index.html'))
    ) {
      return dir;
    }
  }
  return candidates[0];
})();

interface FirebaseAppletConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  oAuthClientId?: string;
}

const FALLBACK_FIREBASE_CONFIG: FirebaseAppletConfig = {
  projectId: 'gen-lang-client-0628912980',
  appId: '1:909858042447:web:839913e99b19985043703a',
  apiKey: 'AIzaSyDUSQOQkp6_XbMAsLyF9iRWKsmkYcvGOAg',
  authDomain: 'gen-lang-client-0628912980.firebaseapp.com',
  firestoreDatabaseId: 'ai-studio-bab891f4-125f-44b0-b21a-36d56f59a92f',
  storageBucket: 'gen-lang-client-0628912980.firebasestorage.app',
  messagingSenderId: '909858042447',
  oAuthClientId: '909858042447-ju34k3hsh2aeskbpp6a2thuojv0mm38d.apps.googleusercontent.com',
};

const firebaseConfig: FirebaseAppletConfig = (() => {
  const configCandidates = [
    path.join(APP_ROOT, 'firebase-applet-config.json'),
    path.join(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(CURRENT_DIR, 'firebase-applet-config.json'),
    path.resolve(CURRENT_DIR, '..', 'firebase-applet-config.json'),
  ];
  for (const candidate of configCandidates) {
    try {
      if (fs.existsSync(candidate)) {
        return JSON.parse(fs.readFileSync(candidate, 'utf-8')) as FirebaseAppletConfig;
      }
    } catch {
      // continue to next candidate
    }
  }
  return FALLBACK_FIREBASE_CONFIG;
})();

const app = express();
app.set('trust proxy', true);
const RAW_PORT = (process.env.PORT || '3000').trim();
const PORT: number | string = /^\d+$/.test(RAW_PORT) ? Number(RAW_PORT) : RAW_PORT;
const CANONICAL_DEFAULT_ORIGIN = 'https://www.somoyreport.com';

// ---------------------------------------------------------------------------
// Media Upload & Serving (registered BEFORE 256kb global JSON limit!)
// ---------------------------------------------------------------------------
const PUBLIC_UPLOADS_DIR = path.resolve(APP_ROOT, 'public', 'uploads');
const DIST_UPLOADS_DIR = path.resolve(APP_ROOT, 'dist', 'uploads');
const TMP_UPLOADS_DIR = '/tmp/cdp-uploads';

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  ogg: 'video/ogg',
  '3gp': 'video/3gpp',
};

const MAX_MEDIA_UPLOAD_BYTES = 50 * 1024 * 1024;

function ensureDir(dirPath: string) {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  } catch {
    // ignore read-only directory errors
  }
}

function isValidCanonicalMediaFileName(name: string): boolean {
  return /^med_[a-z0-9]+_[a-z0-9]+\.(jpg|jpeg|png|webp|gif|avif|mp4|m4v|webm|mov|ogv|3gp)$/i.test(
    name
  );
}

function saveUploadedBuffer(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  preferredName?: string
) {
  if (!buffer.length || buffer.length > MAX_MEDIA_UPLOAD_BYTES) {
    throw new Error('ফাইলের সাইজ ১ বাইট থেকে ৫০ এমবি-র মধ্যে হতে হবে।');
  }

  const safeOriginal = String(fileName || 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
  const rawExt = (safeOriginal.split('.').pop() || '').toLowerCase();
  const mimeLower = String(mimeType || '').toLowerCase();
  let ext = rawExt && MIME_BY_EXT[rawExt] ? rawExt : '';
  if (!ext) {
    if (mimeLower.includes('png')) ext = 'png';
    else if (mimeLower.includes('webp')) ext = 'webp';
    else if (mimeLower.includes('gif')) ext = 'gif';
    else if (mimeLower.includes('avif')) ext = 'avif';
    else if (mimeLower.includes('quicktime') || mimeLower.includes('mov')) ext = 'mov';
    else if (mimeLower.includes('webm')) ext = 'webm';
    else if (mimeLower.includes('ogg')) ext = 'ogv';
    else if (mimeLower.includes('3gpp')) ext = '3gp';
    else if (mimeLower.includes('mp4') || mimeLower.startsWith('video/')) ext = 'mp4';
    else ext = 'jpg';
  }

  const finalMime =
    MIME_BY_EXT[ext] ||
    (mimeLower.startsWith('image/') || mimeLower.startsWith('video/') ? mimeLower : 'image/jpeg');
  const cleanPreferred = preferredName ? String(preferredName).trim() : '';
  const finalName = isValidCanonicalMediaFileName(cleanPreferred)
    ? cleanPreferred
    : `med_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.${ext}`;

  ensureDir(TMP_UPLOADS_DIR);
  fs.writeFileSync(path.join(TMP_UPLOADS_DIR, finalName), buffer);

  let publicPersisted = false;
  if (!process.env.VERCEL) {
    try {
      ensureDir(PUBLIC_UPLOADS_DIR);
      fs.writeFileSync(path.join(PUBLIC_UPLOADS_DIR, finalName), buffer);
      publicPersisted = true;
    } catch {
      // ignore if public is read-only in production
    }
  }

  try {
    if (fs.existsSync(path.resolve(APP_ROOT, 'dist'))) {
      ensureDir(DIST_UPLOADS_DIR);
      fs.writeFileSync(path.join(DIST_UPLOADS_DIR, finalName), buffer);
    }
  } catch {
    // ignore if dist is not writable
  }

  return {
    url: `/uploads/${finalName}`,
    fileName: finalName,
    storagePath: `uploads/${finalName}`,
    sizeBytes: buffer.length,
    mimeType: finalMime,
    ephemeral: !publicPersisted,
  };
}

const hydrationInFlight = new Map<string, Promise<string | null>>();

async function hydrateMediaFromFirestore(fileName: string): Promise<string | null> {
  const existingPromise = hydrationInFlight.get(fileName);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    try {
      const blobId = fileName.replace(/\./g, '_');
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(blobId)) return null;

      const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents/media_blobs/${encodeURIComponent(blobId)}`;
      const keyParam = `key=${encodeURIComponent(firebaseConfig.apiKey)}`;
      const metaRes = await fetch(`${baseDocUrl}?${keyParam}`);
      if (!metaRes.ok) return null;

      const metaJson = (await metaRes.json()) as {
        fields?: {
          status?: { stringValue?: string };
          chunkCount?: { integerValue?: string; doubleValue?: number };
        };
      };
      const status = metaJson.fields?.status?.stringValue;
      const rawCount =
        metaJson.fields?.chunkCount?.integerValue ?? metaJson.fields?.chunkCount?.doubleValue;
      const chunkCount = Number(rawCount || 0);
      if (status !== 'ready' || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 80) {
        return null;
      }

      const buffers: Buffer[] = new Array(chunkCount);
      const BATCH_SIZE = 6;
      for (let start = 0; start < chunkCount; start += BATCH_SIZE) {
        const end = Math.min(chunkCount, start + BATCH_SIZE);
        const batchIndices: number[] = [];
        for (let i = start; i < end; i++) batchIndices.push(i);

        await Promise.all(
          batchIndices.map(async (idx) => {
            const chunkRes = await fetch(`${baseDocUrl}/chunks/${idx}?${keyParam}`);
            if (!chunkRes.ok) {
              throw new Error(`Missing media chunk ${idx}`);
            }
            const chunkJson = (await chunkRes.json()) as {
              fields?: {
                dataBase64?: { stringValue?: string };
              };
            };
            const b64 = chunkJson.fields?.dataBase64?.stringValue;
            if (!b64) {
              throw new Error(`Empty media chunk ${idx}`);
            }
            buffers[idx] = Buffer.from(b64, 'base64');
          })
        );
      }

      const fullBuffer = Buffer.concat(buffers);
      if (!fullBuffer.length) return null;

      ensureDir(TMP_UPLOADS_DIR);
      const tmpTarget = path.join(TMP_UPLOADS_DIR, fileName);
      const atomicStaging = `${tmpTarget}.${Date.now()}.tmp`;
      fs.writeFileSync(atomicStaging, fullBuffer);
      fs.renameSync(atomicStaging, tmpTarget);

      try {
        ensureDir(PUBLIC_UPLOADS_DIR);
        fs.writeFileSync(path.join(PUBLIC_UPLOADS_DIR, fileName), fullBuffer);
      } catch {
        // ignore read-only public dir
      }
      try {
        if (fs.existsSync(path.resolve(APP_ROOT, 'dist'))) {
          ensureDir(DIST_UPLOADS_DIR);
          fs.writeFileSync(path.join(DIST_UPLOADS_DIR, fileName), fullBuffer);
        }
      } catch {
        // ignore
      }

      return tmpTarget;
    } catch {
      return null;
    } finally {
      hydrationInFlight.delete(fileName);
    }
  })();

  hydrationInFlight.set(fileName, task);
  return task;
}

app.post(
  '/api/media/upload',
  express.raw({ type: ['application/octet-stream', 'image/*', 'video/*'], limit: '55mb' }),
  express.json({ limit: '30mb' }),
  (req, res) => {
    try {
      if (Buffer.isBuffer(req.body)) {
        const headerName = String(req.header('x-file-name') || 'media.bin');
        let rawName = headerName;
        try {
          rawName = decodeURIComponent(headerName);
        } catch {
          rawName = headerName;
        }
        const preferredName = String(req.header('x-media-id') || '').trim();
        const rawMime = String(req.header('x-mime-type') || req.header('content-type') || 'application/octet-stream');
        res.json(saveUploadedBuffer(req.body, rawName, rawMime, preferredName));
        return;
      }

      const { fileName, mimeType, dataBase64, mediaId } = (req.body || {}) as {
        fileName?: string;
        mimeType?: string;
        dataBase64?: string;
        mediaId?: string;
      };

      if (!dataBase64 || typeof dataBase64 !== 'string') {
        res.status(400).json({ error: 'কোনো মিডিয়া ডেটা পাওয়া যায়নি।' });
        return;
      }

      const base64Clean = dataBase64.includes(',') ? dataBase64.split(',').pop() || '' : dataBase64;
      const buffer = Buffer.from(base64Clean, 'base64');
      res.json(
        saveUploadedBuffer(buffer, fileName || 'media.bin', mimeType || 'application/octet-stream', mediaId)
      );
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'মিডিয়া আপলোড করতে সমস্যা হয়েছে।',
      });
    }
  }
);

app.get('/uploads/:fileName', async (req, res) => {
  const fileName = String(req.params.fileName || '');
  if (!/^[a-zA-Z0-9._-]+$/.test(fileName)) {
    res.status(400).end();
    return;
  }

  const candidates = [
    path.join(PUBLIC_UPLOADS_DIR, fileName),
    path.join(DIST_UPLOADS_DIR, fileName),
    path.join(TMP_UPLOADS_DIR, fileName),
  ];

  let found = candidates.find((p) => fs.existsSync(p)) || null;
  if (!found) {
    found = await hydrateMediaFromFirestore(fileName);
  }
  if (!found) {
    res.status(404).end();
    return;
  }

  const ext = (fileName.split('.').pop() || 'jpg').toLowerCase();
  res.type(MIME_BY_EXT[ext] || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(found);
});

// ---------------------------------------------------------------------------
// Evergreen News Archive Mirror (Zero-Loss Local Disk Backup & Fast Fallback)
// ---------------------------------------------------------------------------
const ARCHIVE_MIRROR_FILES = [
  '/tmp/cdp-news-archive.json',
  path.resolve(APP_ROOT, 'public', 'evergreen-archive.json'),
];

interface ArchivedNewsEntry {
  id: string;
  slug: string;
  status?: string;
  categorySlug?: string;
  publishedYear?: number;
  publishedAtMs?: number;
  updatedAtMs?: number;
  headlineBn?: string;
  headlineEn?: string;
  summaryBn?: string;
  summaryEn?: string;
  seoTitle?: string;
  seoDescription?: string;
  featuredImage?: string;
  galleryImages?: string[];
  videoUrl?: string;
  authorName?: string;
  tags?: string[];
  searchTokens?: string[];
  [key: string]: unknown;
}

let archiveMirrorCache: Map<string, ArchivedNewsEntry> | null = null;

function loadArchiveMirrorMap(): Map<string, ArchivedNewsEntry> {
  if (archiveMirrorCache) return archiveMirrorCache;
  const map = new Map<string, ArchivedNewsEntry>();
  for (const filePath of ARCHIVE_MIRROR_FILES) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
        articles?: ArchivedNewsEntry[];
      };
      if (Array.isArray(raw.articles)) {
        for (const art of raw.articles) {
          if (art && typeof art.id === 'string' && typeof art.slug === 'string') {
            map.set(art.id, art);
          }
        }
      }
      if (map.size > 0) break;
    } catch {
      // try next mirror file
    }
  }
  archiveMirrorCache = map;
  return map;
}

function persistArchiveMirrorMap(map: Map<string, ArchivedNewsEntry>) {
  const ordered = Array.from(map.values()).sort(
    (a, b) => Number(b.publishedAtMs || b.updatedAtMs || 0) - Number(a.publishedAtMs || a.updatedAtMs || 0)
  );
  const payload = JSON.stringify({
    portal: 'SOMOY REPORT',
    updatedAt: new Date().toISOString(),
    total: ordered.length,
    articles: ordered,
  });
  for (const filePath of ARCHIVE_MIRROR_FILES) {
    try {
      ensureDir(path.dirname(filePath));
      fs.writeFileSync(filePath, payload, 'utf-8');
    } catch {
      // ignore read-only paths in containerized deployments
    }
  }
}

app.post('/api/archive/sync', express.json({ limit: '15mb' }), (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.articles) ? (req.body.articles as ArchivedNewsEntry[]) : [];
    const map = loadArchiveMirrorMap();
    let upserted = 0;
    for (const art of incoming) {
      if (!art || typeof art.id !== 'string' || typeof art.slug !== 'string') continue;
      if (art.status && art.status !== 'published') continue;
      map.set(art.id, art);
      upserted += 1;
    }
    if (upserted > 0) {
      persistArchiveMirrorMap(map);
    }
    res.json({ ok: true, upserted, total: map.size });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Archive sync failed' });
  }
});

app.get('/api/archive/articles', (req, res) => {
  const map = loadArchiveMirrorMap();
  const q = String(req.query.q || '').trim().toLowerCase();
  const category = String(req.query.category || '').trim().toLowerCase();
  const tag = String(req.query.tag || '').trim().toLowerCase();
  const slug = String(req.query.slug || '').trim().toLowerCase();
  const id = String(req.query.id || '').trim();
  const year = Number(req.query.year || 0);
  const maxLimit = Math.min(Math.max(Number(req.query.limit || 100), 1), 1000);

  const items = Array.from(map.values())
    .filter((art) => {
      if (art.status && art.status !== 'published') return false;
      if (id && String(art.id || '') !== id) return false;
      if (slug && String(art.slug || '').toLowerCase() !== slug) return false;
      if (category && category !== 'all' && String(art.categorySlug || '').toLowerCase() !== category) {
        return false;
      }
      if (tag && !(Array.isArray(art.tags) && art.tags.some((t) => String(t).toLowerCase() === tag))) {
        return false;
      }
      if (year >= 1970 && Number(art.publishedYear || 0) !== year) return false;
      if (!q) return true;
      const hay = [
        art.headlineBn,
        art.headlineEn,
        art.summaryBn,
        art.summaryEn,
        art.authorName,
        art.categorySlug,
        art.slug,
        String(art.publishedYear || ''),
        ...(Array.isArray(art.tags) ? art.tags : []),
        ...(Array.isArray(art.searchTokens) ? art.searchTokens : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => Number(b.publishedAtMs || b.updatedAtMs || 0) - Number(a.publishedAtMs || a.updatedAtMs || 0))
    .slice(0, maxLimit);

  res.json({ articles: items, totalArchived: map.size });
});

// ---------------------------------------------------------------------------
// Live Studio Media Relay (Browser Camera / Screen Live Broadcast Segments)
// ---------------------------------------------------------------------------
interface LiveMediaSegment {
  seq: number;
  mimeType: string;
  createdAt: number;
  buffer: Buffer;
}

const LIVE_TMP_DIR = '/tmp/cdp-live';
const MAX_LIVE_SEGMENTS = 8;
let liveStreamSeq = 0;
let liveStreamActiveAt = 0;
let liveStreamMime = 'video/webm';
const liveSegments: LiveMediaSegment[] = [];
const verifiedAdminTokenCache = new Map<string, { uid: string; email: string; expiresAt: number }>();

const SERVER_BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'treadkingmabashar879@gmail.com',
  'mahmudreaz43@gmail.com',
  'somoyreport.news@gmail.com',
]);

const SERVER_BOOTSTRAPPED_ADMIN_UIDS = new Set([
  'j4mF7mgAlPS5S9Se5Q3ID6Qds9w2',
  'UVTS9B7eIYRu4BLdsZr7vj8jEs83',
  'UVTS9B7elYRu4BLdsZr7vj8jEs83',
  'VR7OmFApVISiSwSgmkGrlTxoyCJ3',
  'VR7OmFApVISiSwSgmkGrITxoyCJ3',
  'VR7OmFApVlSiSwSgmkGrlTxoyCJ3',
  'VR7OmFApVlSiSwSgmkGrITxoyCJ3',
]);

async function verifyFirebaseAdminFromRequest(
  req: express.Request
): Promise<{ ok: boolean; uid?: string; email?: string; error?: string }> {
  const authHeader = String(req.header('authorization') || '');
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) {
    return { ok: false, error: 'Missing Authorization Bearer token.' };
  }

  const cached = verifiedAdminTokenCache.get(idToken);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, uid: cached.uid, email: cached.email };
  }

  try {
    const lookupUrl = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}`;
    const lookupResp = await fetch(lookupUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    if (!lookupResp.ok) {
      return { ok: false, error: 'Invalid Firebase session token.' };
    }
    const lookupData = (await lookupResp.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        providerUserInfo?: Array<{ providerId?: string; email?: string }>;
      }>;
    };
    const u = lookupData.users?.[0];
    const rawEmail =
      u?.email ||
      u?.providerUserInfo?.find((p) => p?.providerId === 'google.com' && p?.email)?.email ||
      '';
    const email = rawEmail.trim().toLowerCase();
    const uid = (u?.localId || '').trim();
    const isBootstrapUid = SERVER_BOOTSTRAPPED_ADMIN_UIDS.has(uid);
    const isVerified = Boolean(
      isBootstrapUid ||
        u?.emailVerified ||
        u?.providerUserInfo?.some((p) => p?.providerId === 'google.com')
    );
    if (!uid || !isVerified) {
      return { ok: false, error: 'Verified Google account required.' };
    }

    let authorized = isBootstrapUid || SERVER_BOOTSTRAPPED_ADMIN_EMAILS.has(email);
    if (!authorized) {
      const userDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        firebaseConfig.projectId
      )}/databases/${encodeURIComponent(
        firebaseConfig.firestoreDatabaseId || '(default)'
      )}/documents/users/${encodeURIComponent(uid)}?key=${encodeURIComponent(firebaseConfig.apiKey)}`;
      const docResp = await fetch(userDocUrl, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (docResp.ok) {
        const userDoc = (await docResp.json()) as {
          fields?: { role?: { stringValue?: string }; status?: { stringValue?: string } };
        };
        const role = userDoc.fields?.role?.stringValue || '';
        const status = userDoc.fields?.status?.stringValue || '';
        if (
          status === 'active' &&
          ['super_admin', 'editor', 'news_manager'].includes(role)
        ) {
          authorized = true;
        }
      }
    }

    if (!authorized) {
      return { ok: false, error: 'Admin editorial role required.' };
    }

    verifiedAdminTokenCache.set(idToken, {
      uid,
      email,
      expiresAt: Date.now() + 2 * 60 * 1000,
    });
    return { ok: true, uid, email };
  } catch {
    return { ok: false, error: 'Auth verification failed.' };
  }
}

app.post(
  '/api/live/ingest',
  express.raw({ type: ['application/octet-stream', 'video/*', 'audio/*'], limit: '8mb' }),
  async (req, res) => {
    const authCheck = await verifyFirebaseAdminFromRequest(req);
    if (!authCheck.ok) {
      res.status(403).json({ error: authCheck.error || 'Unauthorized' });
      return;
    }

    if (!Buffer.isBuffer(req.body) || req.body.length < 256) {
      res.status(400).json({ error: 'Empty live segment.' });
      return;
    }

    const mimeType = String(req.header('x-mime-type') || req.header('content-type') || 'video/webm')
      .split(';')[0]
      .trim() || 'video/webm';

    liveStreamSeq += 1;
    liveStreamActiveAt = Date.now();
    liveStreamMime = mimeType;

    const seg: LiveMediaSegment = {
      seq: liveStreamSeq,
      mimeType,
      createdAt: liveStreamActiveAt,
      buffer: req.body,
    };
    liveSegments.push(seg);
    while (liveSegments.length > MAX_LIVE_SEGMENTS) {
      const removed = liveSegments.shift();
      if (removed) {
        try {
          fs.unlinkSync(path.join(LIVE_TMP_DIR, `seg_${removed.seq}.bin`));
        } catch {
          // ignore
        }
      }
    }

    try {
      ensureDir(LIVE_TMP_DIR);
      fs.writeFileSync(path.join(LIVE_TMP_DIR, `seg_${seg.seq}.bin`), req.body);
      fs.writeFileSync(
        path.join(LIVE_TMP_DIR, 'meta.json'),
        JSON.stringify({ latestSeq: seg.seq, mimeType, activeAt: liveStreamActiveAt })
      );
    } catch {
      // ignore fs write errors
    }

    res.json({ ok: true, seq: seg.seq, activeAt: liveStreamActiveAt });
  }
);

app.post('/api/live/reset', async (req, res) => {
  const authCheck = await verifyFirebaseAdminFromRequest(req);
  if (!authCheck.ok) {
    res.status(403).json({ error: authCheck.error || 'Unauthorized' });
    return;
  }
  liveSegments.length = 0;
  liveStreamActiveAt = 0;
  try {
    if (fs.existsSync(LIVE_TMP_DIR)) {
      for (const f of fs.readdirSync(LIVE_TMP_DIR)) {
        fs.unlinkSync(path.join(LIVE_TMP_DIR, f));
      }
    }
  } catch {
    // ignore
  }
  res.json({ ok: true });
});

app.get('/api/live/playlist', (_req, res) => {
  const isFresh = liveSegments.length > 0 && Date.now() - liveStreamActiveAt < 25000;
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    active: isFresh,
    latestSeq: liveStreamSeq,
    mimeType: liveStreamMime,
    segments: isFresh
      ? liveSegments.map((s) => ({
          seq: s.seq,
          mimeType: s.mimeType,
          createdAt: s.createdAt,
          url: `/api/live/segment/${s.seq}`,
        }))
      : [],
  });
});

app.get('/api/live/segment/:seq', (req, res) => {
  const seqNum = Number(req.params.seq);
  if (!Number.isInteger(seqNum) || seqNum <= 0) {
    res.status(400).end();
    return;
  }
  const inMem = liveSegments.find((s) => s.seq === seqNum);
  if (inMem) {
    res.setHeader('Content-Type', inMem.mimeType || 'video/webm');
    res.setHeader('Cache-Control', 'no-store');
    res.send(inMem.buffer);
    return;
  }
  const diskFile = path.join(LIVE_TMP_DIR, `seg_${seqNum}.bin`);
  if (fs.existsSync(diskFile)) {
    res.setHeader('Content-Type', liveStreamMime || 'video/webm');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(diskFile);
    return;
  }
  res.status(404).end();
});

app.use(express.json({ limit: '256kb' }));

// Lightweight session visitor counter for real server-side visit metrics
const ARTICLE_VIEWS_CACHE_FILE = '/tmp/cdp-article-views.json';
let todayKey = new Date().toISOString().slice(0, 10);
let todayVisitors = 0;
let totalViews = 0;
const articleViewsMap: Record<string, number> = (() => {
  try {
    if (fs.existsSync(ARTICLE_VIEWS_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ARTICLE_VIEWS_CACHE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, number>;
      }
    }
  } catch {
    // ignore corrupt/unavailable cache
  }
  return {};
})();

function persistArticleViewsMap() {
  try {
    fs.writeFileSync(ARTICLE_VIEWS_CACHE_FILE, JSON.stringify(articleViewsMap), 'utf8');
  } catch {
    // ignore read-only fs errors
  }
}

function resetIfNewDay() {
  const currentDay = new Date().toISOString().slice(0, 10);
  if (currentDay !== todayKey) {
    todayKey = currentDay;
    todayVisitors = 0;
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'somoy-report', domain: 'www.somoyreport.com' });
});

app.get('/__/firebase/init.json', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    projectId: firebaseConfig.projectId,
    appId: firebaseConfig.appId,
    apiKey: firebaseConfig.apiKey,
    authDomain: firebaseConfig.authDomain,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
  });
});

app.all('/__/auth/*', async (req, res) => {
  try {
    const upstreamUrl = `https://${firebaseConfig.authDomain}${req.originalUrl}`;
    const headers: Record<string, string> = {};
    const ct = req.header('content-type');
    if (ct) headers['content-type'] = ct;
    const ua = req.header('user-agent');
    if (ua) headers['user-agent'] = ua;
    const upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      redirect: 'manual',
    });
    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding') {
        return;
      }
      res.setHeader(key, value);
    });
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch {
    res.status(502).send('Auth proxy unavailable');
  }
});

const firstPartyOAuthProbeCache = new Map<string, { ready: boolean; checkedAt: number }>();

app.get('/api/auth/first-party-status', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const rawHost = String(req.header('x-forwarded-host') || req.header('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const host = rawHost.split(':')[0];
  const isCustomHttpsHost =
    Boolean(host) &&
    host !== 'localhost' &&
    host !== '127.0.0.1' &&
    !host.endsWith('.firebaseapp.com') &&
    !host.endsWith('.web.app') &&
    !host.endsWith('.run.app');

  const clientId =
    firebaseConfig.oAuthClientId ||
    FALLBACK_FIREBASE_CONFIG.oAuthClientId ||
    '';

  if (!isCustomHttpsHost || !clientId) {
    res.json({
      firstPartyReady: false,
      authDomain: firebaseConfig.authDomain,
      redirectUri: host ? `https://${host}/__/auth/handler` : '',
      clientId,
    });
    return;
  }

  const cached = firstPartyOAuthProbeCache.get(host);
  if (cached && Date.now() - cached.checkedAt < 60 * 1000) {
    res.json({
      firstPartyReady: cached.ready,
      authDomain: cached.ready ? host : firebaseConfig.authDomain,
      redirectUri: `https://${host}/__/auth/handler`,
      clientId,
    });
    return;
  }

  try {
    const redirectUri = `https://${host}/__/auth/handler`;
    const oauthCheckUrl =
      'https://accounts.google.com/o/oauth2/auth' +
      `?response_type=code` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=openid+email+profile`;
    const probeResp = await fetchWithTimeout(oauthCheckUrl, { method: 'GET', redirect: 'manual' }, 3500);
    const location = (probeResp.headers.get('location') || '').toLowerCase();
    const ready =
      probeResp.status >= 300 &&
      probeResp.status < 400 &&
      Boolean(location) &&
      !location.includes('oauth/error') &&
      !location.includes('redirect_uri_mismatch');

    firstPartyOAuthProbeCache.set(host, { ready, checkedAt: Date.now() });
    res.json({
      firstPartyReady: ready,
      authDomain: ready ? host : firebaseConfig.authDomain,
      redirectUri,
      clientId,
    });
  } catch {
    res.json({
      firstPartyReady: false,
      authDomain: firebaseConfig.authDomain,
      redirectUri: `https://${host}/__/auth/handler`,
      clientId,
    });
  }
});

app.post('/api/analytics/view', (req, res) => {
  resetIfNewDay();
  todayVisitors += 1;
  totalViews += 1;
  const rawArticleId =
    req.body && typeof req.body.articleId === 'string' ? req.body.articleId.trim() : '';
  let articleViews: number | undefined;
  if (rawArticleId && rawArticleId.length <= 120) {
    articleViewsMap[rawArticleId] = (articleViewsMap[rawArticleId] || 0) + 1;
    articleViews = articleViewsMap[rawArticleId];
    persistArticleViewsMap();
  }
  res.json({ ok: true, articleId: rawArticleId || undefined, views: articleViews });
});

app.get('/api/analytics/summary', (_req, res) => {
  resetIfNewDay();
  res.json({ todayKey, todayVisitors, totalViews, trackedArticles: Object.keys(articleViewsMap).length });
});

app.get('/api/analytics/article-views', (_req, res) => {
  res.json({ views: articleViewsMap });
});

// ---------------------------------------------------------------------------
// Auto-Publish, Google Indexing API, Search Engine Discovery (WebSub, IndexNow) & Social Dispatch
// ---------------------------------------------------------------------------
const INDEXNOW_KEY_FILE = '/tmp/cdp-indexnow-key.txt';
const DISTRIBUTION_LOGS_FILE = '/tmp/cdp-distribution-logs.json';
let cachedIndexNowKey = (process.env.INDEXNOW_KEY || '').trim();
try {
  if (!cachedIndexNowKey && fs.existsSync(INDEXNOW_KEY_FILE)) {
    cachedIndexNowKey = fs.readFileSync(INDEXNOW_KEY_FILE, 'utf8').trim();
  }
} catch {
  // ignore
}

function ensureIndexNowKey(): string {
  if (cachedIndexNowKey && /^[a-zA-Z0-9_-]{8,128}$/.test(cachedIndexNowKey)) {
    return cachedIndexNowKey;
  }
  const generated = crypto.randomBytes(16).toString('hex');
  cachedIndexNowKey = generated;
  try {
    fs.writeFileSync(INDEXNOW_KEY_FILE, generated, 'utf8');
  } catch {
    // ignore
  }
  return generated;
}

interface DistributionLogEntry {
  id: string;
  at: string;
  articleUrl: string;
  headline: string;
  results: Array<{ channel: string; ok: boolean; detail: string }>;
}
const distributionLogs: DistributionLogEntry[] = (() => {
  try {
    if (fs.existsSync(DISTRIBUTION_LOGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DISTRIBUTION_LOGS_FILE, 'utf8'));
      if (Array.isArray(parsed)) return parsed.slice(0, 30) as DistributionLogEntry[];
    }
  } catch {
    // ignore
  }
  return [];
})();

function recordDistributionLog(entry: DistributionLogEntry) {
  distributionLogs.unshift(entry);
  if (distributionLogs.length > 30) {
    distributionLogs.length = 30;
  }
  try {
    fs.writeFileSync(DISTRIBUTION_LOGS_FILE, JSON.stringify(distributionLogs), 'utf8');
  } catch {
    // ignore
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

const googleIndexingTokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

async function publishUrlToGoogleIndexingApi(
  rawServiceAccountJson: string,
  targetUrl: string
): Promise<{ channel: string; ok: boolean; detail: string }> {
  const channel = 'Google Indexing API';
  const trimmed = (rawServiceAccountJson || '').trim();
  if (!trimmed) {
    return { channel, ok: false, detail: 'Not configured' };
  }

  let creds: { client_email?: string; private_key?: string; token_uri?: string };
  try {
    creds = JSON.parse(trimmed) as { client_email?: string; private_key?: string; token_uri?: string };
  } catch {
    return { channel, ok: false, detail: 'Invalid Service Account JSON' };
  }

  const clientEmail = (creds.client_email || '').trim();
  const privateKey = (creds.private_key || '').replace(/\\n/g, '\n').trim();
  const tokenUri = (creds.token_uri || 'https://oauth2.googleapis.com/token').trim();
  if (!clientEmail || !privateKey.includes('PRIVATE KEY')) {
    return { channel, ok: false, detail: 'Missing client_email or private_key' };
  }

  try {
    let accessToken = '';
    const cached = googleIndexingTokenCache.get(clientEmail);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      accessToken = cached.accessToken;
    } else {
      const nowSec = Math.floor(Date.now() / 1000);
      const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claimB64 = base64UrlEncode(
        JSON.stringify({
          iss: clientEmail,
          scope: 'https://www.googleapis.com/auth/indexing',
          aud: tokenUri,
          exp: nowSec + 3600,
          iat: nowSec,
        })
      );
      const signingInput = `${headerB64}.${claimB64}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(signingInput);
      signer.end();
      const signatureB64 = base64UrlEncode(signer.sign(privateKey));
      const assertion = `${signingInput}.${signatureB64}`;

      const tokenForm = new URLSearchParams();
      tokenForm.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      tokenForm.set('assertion', assertion);

      const tokenResp = await fetchWithTimeout(
        tokenUri,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenForm.toString(),
        },
        6000
      );
      if (!tokenResp.ok) {
        const errText = await tokenResp.text().catch(() => '');
        return {
          channel,
          ok: false,
          detail: `Auth HTTP ${tokenResp.status}${errText ? `: ${errText.slice(0, 60)}` : ''}`,
        };
      }
      const tokenData = (await tokenResp.json()) as { access_token?: string; expires_in?: number };
      if (!tokenData.access_token) {
        return { channel, ok: false, detail: 'No access_token returned' };
      }
      accessToken = tokenData.access_token;
      googleIndexingTokenCache.set(clientEmail, {
        accessToken,
        expiresAt: Date.now() + Number(tokenData.expires_in || 3500) * 1000,
      });
    }

    const idxResp = await fetchWithTimeout(
      'https://indexing.googleapis.com/v3/urlNotifications:publish',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          url: targetUrl,
          type: 'URL_UPDATED',
        }),
      },
      6000
    );

    if (idxResp.ok) {
      return { channel, ok: true, detail: `HTTP ${idxResp.status} (Instant)` };
    }
    const errBody = await idxResp.text().catch(() => '');
    return {
      channel,
      ok: false,
      detail: `HTTP ${idxResp.status}${errBody.includes('Permission denied') ? ' (Add client_email as GSC Owner)' : ''}`,
    };
  } catch (err) {
    return {
      channel,
      ok: false,
      detail: err instanceof Error ? err.message : 'Indexing failed',
    };
  }
}

app.get('/indexnow-key.txt', (_req, res) => {
  const key = ensureIndexNowKey();
  res.type('text/plain').setHeader('Cache-Control', 'no-cache').send(key);
});

app.get('/api/distribution/logs', async (req, res) => {
  const authCheck = await verifyFirebaseAdminFromRequest(req);
  if (!authCheck.ok) {
    res.status(403).json({ error: authCheck.error || 'Unauthorized' });
    return;
  }
  res.json({ logs: distributionLogs });
});

app.post('/api/distribution/ping-search', async (req, res) => {
  const authCheck = await verifyFirebaseAdminFromRequest(req);
  if (!authCheck.ok) {
    res.status(403).json({ error: authCheck.error || 'Unauthorized' });
    return;
  }

  const baseUrl = resolveBaseUrl(req);
  const bodyKey = typeof req.body?.indexNowKey === 'string' ? req.body.indexNowKey.trim() : '';
  if (bodyKey) {
    cachedIndexNowKey = bodyKey;
    try {
      fs.writeFileSync(INDEXNOW_KEY_FILE, bodyKey, 'utf8');
    } catch {
      // ignore
    }
  }
  const effectiveKey = bodyKey || ensureIndexNowKey();
  const saJson =
    (typeof req.body?.googleServiceAccountJson === 'string'
      ? req.body.googleServiceAccountJson.trim()
      : '') || (process.env.GOOGLE_INDEXING_SA_JSON || '').trim();

  if (typeof req.body?.googleSiteVerification === 'string') {
    cachedPortalSeoSettings = {
      token: req.body.googleSiteVerification.trim(),
      fetchedAt: Date.now(),
    };
  }

  const results: Array<{ channel: string; ok: boolean; detail: string }> = [];

  // 1. WebSub / PubSubHubbub RSS hub ping for Google Discover & Feed Aggregators
  try {
    const form = new URLSearchParams();
    form.set('hub.mode', 'publish');
    form.set('hub.url', `${baseUrl}/rss.xml`);
    const wsResp = await fetchWithTimeout('https://pubsubhubbub.appspot.com/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    results.push({
      channel: 'Google WebSub / RSS Hub',
      ok: wsResp.ok || wsResp.status === 204,
      detail: `HTTP ${wsResp.status}`,
    });
  } catch (err) {
    results.push({
      channel: 'Google WebSub / RSS Hub',
      ok: false,
      detail: err instanceof Error ? err.message : 'Ping failed',
    });
  }

  // 2. Google Indexing API test (if Service Account configured)
  if (saJson) {
    const latestSlugs = await fetchPublishedArticleSlugs().catch(() => []);
    const targetUrl = latestSlugs[0]?.slug
      ? `${baseUrl}/article/${encodeURIComponent(latestSlugs[0].slug)}`
      : `${baseUrl}/`;
    results.push(await publishUrlToGoogleIndexingApi(saJson, targetUrl));
  }

  // 3. IndexNow Instant Search Engine Submission (Bing / Yandex / Naver / DuckDuckGo)
  if (effectiveKey) {
    try {
      const host = new URL(baseUrl).hostname;
      const idxResp = await fetchWithTimeout('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          host,
          key: effectiveKey,
          keyLocation: `${baseUrl}/indexnow-key.txt`,
          urlList: [
            `${baseUrl}/`,
            `${baseUrl}/rss.xml`,
            `${baseUrl}/news-sitemap.xml`,
            `${baseUrl}/sitemap.xml`,
          ],
        }),
      });
      results.push({
        channel: 'IndexNow Search Ping',
        ok: idxResp.ok || idxResp.status === 202,
        detail: `HTTP ${idxResp.status}`,
      });
    } catch (err) {
      results.push({
        channel: 'IndexNow Search Ping',
        ok: false,
        detail: err instanceof Error ? err.message : 'Failed',
      });
    }
  }

  res.json({ ok: results.some((r) => r.ok), results });
});

app.post('/api/distribution/publish-notify', async (req, res) => {
  const authCheck = await verifyFirebaseAdminFromRequest(req);
  if (!authCheck.ok) {
    res.status(403).json({ error: authCheck.error || 'Unauthorized' });
    return;
  }

  const reqBase =
    typeof req.body?.baseUrl === 'string' && /^https?:\/\//i.test(req.body.baseUrl)
      ? req.body.baseUrl.replace(/\/+$/, '')
      : resolveBaseUrl(req);
  const article = (req.body?.article || {}) as {
    id?: string;
    slug?: string;
    headlineBn?: string;
    headlineEn?: string;
    summaryBn?: string;
    summaryEn?: string;
    contentBn?: string;
    contentEn?: string;
    featuredImage?: string;
    categorySlug?: string;
    authorName?: string;
    tags?: string[];
    publishedAtMs?: number;
  };

  if (!article.slug) {
    res.status(400).json({ error: 'Article slug is required.' });
    return;
  }

  const cfg = (req.body?.config || {}) as {
    autoIndexOnPublish?: boolean;
    autoWebSubOnPublish?: boolean;
    autoSocialWebhookOnPublish?: boolean;
    indexNowKey?: string;
    googleServiceAccountJson?: string;
    telegramBotToken?: string;
    telegramChatId?: string;
    facebookPageId?: string;
    facebookPageAccessToken?: string;
    webhookUrl?: string;
  };

  const indexNowKey =
    (cfg.indexNowKey || process.env.INDEXNOW_KEY || '').trim() || ensureIndexNowKey();
  if (indexNowKey && indexNowKey !== cachedIndexNowKey) {
    cachedIndexNowKey = indexNowKey;
    try {
      fs.writeFileSync(INDEXNOW_KEY_FILE, indexNowKey, 'utf8');
    } catch {
      // ignore
    }
  }

  // Upsert article into archive mirror BEFORE notifying Google Hub / Indexing API so feeds contain it immediately
  try {
    const mirror = loadArchiveMirrorMap();
    const docId = (article.id || `art_${article.slug.replace(/[^a-z0-9]/gi, '').slice(0, 24)}`).trim();
    const existing = mirror.get(docId);
    const nowMs = Date.now();
    mirror.set(docId, {
      ...(existing || {}),
      id: docId,
      slug: article.slug,
      status: 'published',
      headlineBn: article.headlineBn || existing?.headlineBn || '',
      headlineEn: article.headlineEn || existing?.headlineEn || '',
      summaryBn: article.summaryBn || existing?.summaryBn || '',
      summaryEn: article.summaryEn || existing?.summaryEn || '',
      contentBn: article.contentBn || existing?.contentBn || '',
      contentEn: article.contentEn || existing?.contentEn || '',
      featuredImage: article.featuredImage || existing?.featuredImage || '',
      categorySlug: article.categorySlug || existing?.categorySlug || 'bangladesh',
      authorName: article.authorName || existing?.authorName || 'SOMOY REPORT Desk',
      tags: Array.isArray(article.tags) && article.tags.length > 0 ? article.tags : existing?.tags || [],
      publishedAtMs: Number(article.publishedAtMs || existing?.publishedAtMs || nowMs),
      updatedAtMs: nowMs,
    });
    persistArchiveMirrorMap(mirror);
  } catch {
    // non-fatal mirror pre-warm error
  }

  const articleUrl = `${reqBase}/article/${encodeURIComponent(article.slug)}`;
  const shareUrl = article.id ? `${reqBase}/n/${encodeURIComponent(article.id)}` : articleUrl;
  const headline = (article.headlineBn || article.headlineEn || article.slug).trim();
  const summary = (article.summaryBn || article.summaryEn || '').trim();
  const imageUrl = article.featuredImage ? resolvePublicAssetUrl(article.featuredImage, reqBase) : '';
  const googleSaJson = (cfg.googleServiceAccountJson || process.env.GOOGLE_INDEXING_SA_JSON || '').trim();

  const tasks: Array<Promise<{ channel: string; ok: boolean; detail: string }>> = [];

  if (cfg.autoWebSubOnPublish !== false) {
    tasks.push(
      (async () => {
        try {
          const form = new URLSearchParams();
          form.set('hub.mode', 'publish');
          form.set('hub.url', `${reqBase}/rss.xml`);
          const r = await fetchWithTimeout('https://pubsubhubbub.appspot.com/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString(),
          });
          return {
            channel: 'Google WebSub / RSS Hub',
            ok: r.ok || r.status === 204,
            detail: `HTTP ${r.status}`,
          };
        } catch (err) {
          return {
            channel: 'Google WebSub / RSS Hub',
            ok: false,
            detail: err instanceof Error ? err.message : 'Failed',
          };
        }
      })()
    );
  }

  if (cfg.autoIndexOnPublish !== false && googleSaJson) {
    tasks.push(publishUrlToGoogleIndexingApi(googleSaJson, articleUrl));
  }

  if (cfg.autoIndexOnPublish !== false && indexNowKey) {
    tasks.push(
      (async () => {
        try {
          const host = new URL(reqBase).hostname;
          const r = await fetchWithTimeout('https://api.indexnow.org/indexnow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              host,
              key: indexNowKey,
              keyLocation: `${reqBase}/indexnow-key.txt`,
              urlList: [articleUrl, `${reqBase}/news-sitemap.xml`, `${reqBase}/`],
            }),
          });
          return {
            channel: 'IndexNow Search Engine Ping',
            ok: r.ok || r.status === 202,
            detail: `HTTP ${r.status}`,
          };
        } catch (err) {
          return {
            channel: 'IndexNow Search Engine Ping',
            ok: false,
            detail: err instanceof Error ? err.message : 'Failed',
          };
        }
      })()
    );
  }

  const tgToken = (cfg.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChat = (cfg.telegramChatId || process.env.TELEGRAM_CHAT_ID || '').trim();
  if (cfg.autoSocialWebhookOnPublish !== false && tgToken && tgChat) {
    tasks.push(
      (async () => {
        try {
          const text = `📰 ${headline}\n\n${summary ? `${summary.slice(0, 180)}\n\n` : ''}🔗 বিস্তারিত পড়ুন: ${shareUrl}`;
          const endpoint = imageUrl
            ? `https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendPhoto`
            : `https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendMessage`;
          const payload = imageUrl
            ? { chat_id: tgChat, photo: imageUrl, caption: text.slice(0, 1000) }
            : { chat_id: tgChat, text: text.slice(0, 4000) };
          const r = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          return {
            channel: 'Telegram Channel',
            ok: r.ok,
            detail: r.ok ? 'Auto-posted' : `HTTP ${r.status}`,
          };
        } catch (err) {
          return {
            channel: 'Telegram Channel',
            ok: false,
            detail: err instanceof Error ? err.message : 'Failed',
          };
        }
      })()
    );
  }

  const fbPageId = (cfg.facebookPageId || process.env.FACEBOOK_PAGE_ID || '').trim();
  const fbToken = (cfg.facebookPageAccessToken || process.env.FACEBOOK_PAGE_ACCESS_TOKEN || '').trim();
  if (cfg.autoSocialWebhookOnPublish !== false && fbPageId && fbToken) {
    tasks.push(
      (async () => {
        try {
          const r = await fetchWithTimeout(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(fbPageId)}/feed`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message: `${headline}${summary ? `\n\n${summary.slice(0, 220)}` : ''}`,
                link: shareUrl,
                access_token: fbToken,
              }),
            }
          );
          return {
            channel: 'Facebook Page',
            ok: r.ok,
            detail: r.ok ? 'Auto-posted' : `HTTP ${r.status}`,
          };
        } catch (err) {
          return {
            channel: 'Facebook Page',
            ok: false,
            detail: err instanceof Error ? err.message : 'Failed',
          };
        }
      })()
    );
  }

  const hookUrl = (cfg.webhookUrl || process.env.AUTO_PUBLISH_WEBHOOK_URL || '').trim();
  if (cfg.autoSocialWebhookOnPublish !== false && /^https?:\/\//i.test(hookUrl)) {
    tasks.push(
      (async () => {
        try {
          const r = await fetchWithTimeout(hookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              event: 'article.published',
              title: headline,
              headlineBn: article.headlineBn || '',
              headlineEn: article.headlineEn || '',
              summary,
              url: articleUrl,
              shareUrl,
              imageUrl,
              category: article.categorySlug || 'bangladesh',
              rssUrl: `${reqBase}/rss.xml`,
              publishedAt: new Date().toISOString(),
            }),
          });
          return {
            channel: 'Zapier / Make Webhook',
            ok: r.ok,
            detail: `HTTP ${r.status}`,
          };
        } catch (err) {
          return {
            channel: 'Zapier / Make Webhook',
            ok: false,
            detail: err instanceof Error ? err.message : 'Failed',
          };
        }
      })()
    );
  }

  const results = await Promise.all(tasks);
  recordDistributionLog({
    id: `dist_${Date.now()}`,
    at: new Date().toISOString(),
    articleUrl,
    headline,
    results,
  });

  res.json({ ok: true, results });
});

// ---------------------------------------------------------------------------
// AI News Desk (12-Hour National News Curation without Source References)
// ---------------------------------------------------------------------------
const VALID_CATEGORY_SLUGS = [
  'bangladesh',
  'international',
  'politics',
  'business',
  'economy',
  'sports',
  'technology',
  'entertainment',
  'jobs',
  'education',
  'health',
  'religion',
  'lifestyle',
  'opinion',
];

interface AiDeskConfig {
  enabled: boolean;
  intervalHours: number;
  articlesPerRun: number;
  focusCategories: string[];
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunStatus: 'idle' | 'running' | 'success' | 'error';
  lastRunMessage: string | null;
  scheduleVersion?: number;
}

interface AiDraftedArticle {
  draftKey: string;
  slug: string;
  headlineBn: string;
  headlineEn: string;
  subheadlineBn: string;
  subheadlineEn: string;
  summaryBn: string;
  summaryEn: string;
  contentBn: string;
  contentEn: string;
  categorySlug: string;
  tags: string[];
  seoTitle: string;
  seoDescription: string;
  seoKeywords: string;
  isFeatured: boolean;
  isBreaking: boolean;
  photoSuggestionBn: string;
  photoSuggestionEn: string;
  generatedAt: string;
}

interface AiDeskState {
  config: AiDeskConfig;
  pendingDrafts: AiDraftedArticle[];
}

const AI_STATE_FILE = '/tmp/cdp-ai-desk-state.json';

function computeNextRunIso(lastRunIso: string | null, intervalHours: number, enabled: boolean): string | null {
  if (!enabled) return null;
  const baseMs = lastRunIso ? Date.parse(lastRunIso) : Date.now();
  return new Date(baseMs + intervalHours * 3600 * 1000).toISOString();
}

function filterNonExpiredDrafts(drafts: AiDraftedArticle[], maxAgeHours = 24): AiDraftedArticle[] {
  const maxAgeMs = Math.max(maxAgeHours, 1) * 3600 * 1000;
  const nowMs = Date.now();
  return drafts.filter((d) => {
    const genMs = d.generatedAt ? Date.parse(d.generatedAt) : 0;
    return Number.isFinite(genMs) && genMs > 0 && nowMs - genMs < maxAgeMs;
  });
}

function loadAiState(): AiDeskState {
  const defaultState: AiDeskState = {
    config: {
      enabled: true,
      intervalHours: 24,
      articlesPerRun: 5,
      focusCategories: ['bangladesh', 'politics', 'economy', 'international', 'technology', 'sports'],
      lastRunAt: null,
      nextRunAt: null,
      lastRunStatus: 'idle',
      lastRunMessage: null,
      scheduleVersion: 2,
    },
    pendingDrafts: [],
  };
  try {
    if (fs.existsSync(AI_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AI_STATE_FILE, 'utf-8')) as Partial<AiDeskState>;
      const isLegacySchedule = (parsed.config?.scheduleVersion || 1) < 2;
      const intervalHours = isLegacySchedule ? 24 : parsed.config?.intervalHours || 24;
      const enabled = parsed.config?.enabled ?? defaultState.config.enabled;
      const lastRunAt = parsed.config?.lastRunAt ?? null;
      return {
        config: {
          ...defaultState.config,
          ...(parsed.config || {}),
          intervalHours,
          scheduleVersion: 2,
          nextRunAt: isLegacySchedule
            ? computeNextRunIso(lastRunAt, intervalHours, enabled)
            : parsed.config?.nextRunAt ?? computeNextRunIso(lastRunAt, intervalHours, enabled),
          lastRunStatus:
            parsed.config?.lastRunStatus === 'running' ? 'idle' : parsed.config?.lastRunStatus || 'idle',
        },
        pendingDrafts: filterNonExpiredDrafts(
          Array.isArray(parsed.pendingDrafts) ? parsed.pendingDrafts : [],
          intervalHours
        ),
      };
    }
  } catch {
    // ignore corrupt temp state
  }
  return defaultState;
}

let aiState: AiDeskState = loadAiState();
let curationInFlight: Promise<AiDraftedArticle[]> | null = null;
let lastBackgroundAttemptMs = 0;

function saveAiState() {
  try {
    fs.writeFileSync(AI_STATE_FILE, JSON.stringify(aiState, null, 2), 'utf-8');
  } catch {
    // ignore filesystem errors in ephemeral containers
  }
}

function pruneExpiredPendingDrafts(): boolean {
  const before = aiState.pendingDrafts.length;
  const maxAgeHours = aiState.config.intervalHours || 24;
  aiState.pendingDrafts = filterNonExpiredDrafts(aiState.pendingDrafts, maxAgeHours);
  if (aiState.pendingDrafts.length !== before) {
    saveAiState();
    return true;
  }
  return false;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing in server environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function sanitizeNoReferencesText(text: string): string {
  if (!text) return '';
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\[\d+\]/g, '')
    .replace(/\((?:সূত্র|Source|Via|According to)[^)]*\)/gi, '')
    .replace(/(?:^|\n)\s*(?:সূত্র|তথ্যসূত্র|Source|Reference)\s*[:：].*$/gim, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeNoReferencesHtml(html: string): string {
  if (!html) return '';
  return html
    .replace(/<a\b[^>]*>(.*?)<\/a>/gi, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\[\d+\]/g, '')
    .replace(/<p[^>]*>\s*(?:সূত্র|তথ্যসূত্র|Source|Reference)\s*[:：].*?<\/p>/gi, '')
    .replace(/(?:সূত্র|তথ্যসূত্র)\s*[:：][^\n<]*/gi, '')
    .trim();
}

function makeSlug(text: string, fallbackIndex: number): string {
  const cleaned = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 110);
  const stamp = Date.now().toString(36).slice(-5);
  return cleaned.length >= 4 ? `${cleaned}-${stamp}` : `national-report-${stamp}-${fallbackIndex}`;
}

interface LiveNewsBrief {
  title: string;
  summary: string;
  pubDate: string;
}

function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = block.match(re);
  return match ? decodeXmlEntities(match[1]) : '';
}

async function fetchSingleFeed(url: string): Promise<LiveNewsBrief[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SomoyReportBot/1.0)' },
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const itemMatches = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];
    const items: LiveNewsBrief[] = [];

    for (const rawItem of itemMatches.slice(0, 10)) {
      let title = extractXmlTag(rawItem, 'title')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+-\s+[^-]+$/, '') // strip trailing " - Media Outlet"
        .replace(/\s+/g, ' ')
        .trim();
      title = sanitizeNoReferencesText(title);

      const rawDesc = extractXmlTag(rawItem, 'description')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const summary = sanitizeNoReferencesText(rawDesc).slice(0, 220);
      const pubDate = extractXmlTag(rawItem, 'pubDate').trim();

      if (title.length >= 12) {
        items.push({ title, summary, pubDate });
      }
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchLiveBangladeshNewsBriefs(): Promise<LiveNewsBrief[]> {
  const feeds = [
    'https://news.google.com/rss?hl=bn&gl=BD&ceid=BD:bn',
    'https://news.google.com/rss?hl=en-BD&gl=BD&ceid=BD:en',
    'https://feeds.bbci.co.uk/bengali/rss.xml',
    'https://www.thedailystar.net/rss.xml',
  ];

  const results = await Promise.allSettled(feeds.map((u) => fetchSingleFeed(u)));
  const combined: LiveNewsBrief[] = [];
  const seen = new Set<string>();

  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    for (const item of res.value) {
      const key = item.title.toLowerCase().slice(0, 60);
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(item);
      }
    }
  }
  return combined.slice(0, 18);
}

async function runAiNewsCuration(options?: {
  count?: number;
  categories?: string[];
  existingHeadlines?: string[];
  persistToPending?: boolean;
}): Promise<AiDraftedArticle[]> {
  if (curationInFlight) {
    return curationInFlight;
  }

  const runPromise = (async () => {
    const ai = getGeminiClient();
    const count = Math.min(Math.max(Number(options?.count || aiState.config.articlesPerRun || 5), 1), 8);
    const categories = (options?.categories?.length ? options.categories : aiState.config.focusCategories).filter(
      (c) => VALID_CATEGORY_SLUGS.includes(c)
    );
    const activeCategories = categories.length > 0 ? categories : ['bangladesh', 'politics', 'economy'];
    const excludeList = (options?.existingHeadlines || []).slice(0, 25);

    aiState.config.lastRunStatus = 'running';
    aiState.config.lastRunMessage = null;
    saveAiState();

    const liveBriefs = await fetchLiveBangladeshNewsBriefs();
    const nowDateStr = new Date().toISOString();

    const systemInstruction = [
      'You are the Chief News Editor of an independent bilingual (Bengali and English) national news portal focused on Bangladesh and key world developments.',
      'You will receive a set of live national and international wire briefs from today.',
      'Select the most significant, diverse, high-impact stories and compose completely original, polished journalistic news reports in BOTH fluent Bengali (বাংলা) and crisp international-standard English.',
      'CRITICAL STRICT RULE: Never include ANY external source names, newspaper names, TV channel names, agency names, journalist names from other outlets, website URLs, domain names, bracketed citations like [1], or phrases such as "সূত্র:", "জানা গেছে ... থেকে", "according to", "reported by", or "source:" anywhere in headlines, summaries, or article content.',
      'Write every article as clean direct reporting ready for editorial photo attachment and admin approval.',
      'Ensure each article body (contentBn and contentEn) is well-structured HTML using <p>, <h2>, and optional <blockquote> tags with 3 to 4 crisp, informative paragraphs.',
    ].join(' ');

    const briefsText =
      liveBriefs.length > 0
        ? liveBriefs
            .map(
              (b, i) =>
                `${i + 1}. [${b.pubDate || 'Today'}] ${b.title}${b.summary && b.summary !== b.title ? ` — ${b.summary}` : ''}`
            )
            .join('\n')
        : 'Focus on the top current national priorities in Bangladesh: governance, banking/economy, infrastructure, technology, education, and cricket/sports.';

    const prompt = [
      `Current timestamp: ${nowDateStr}.`,
      `Today's live wire briefs:\n${briefsText}`,
      `Select and write ${count} distinct, high-priority news reports covering Bangladesh and major developments matching these categories where applicable: ${activeCategories.join(', ')}.`,
      excludeList.length > 0
        ? `Do NOT repeat or rewrite these existing headlines already in our newsroom:\n- ${excludeList.join('\n- ')}`
        : '',
      'For each article provide:',
      '- headlineBn & headlineEn: compelling original newspaper headlines',
      '- subheadlineBn & subheadlineEn: informative 1-line deck',
      '- summaryBn & summaryEn: 2-sentence executive summary',
      '- contentBn & contentEn: crisp 3-4 paragraph HTML news report (NO links, NO source citations, NO external media outlet names)',
      `- categorySlug: must be one of [${VALID_CATEGORY_SLUGS.join(', ')}]`,
      '- tags: 2 to 4 short lowercase topic slugs (letters, numbers, hyphens only)',
      '- seoTitle, seoDescription, seoKeywords',
      '- isFeatured: true for the top 1-2 biggest national stories, false otherwise',
      '- isBreaking: true only if urgent breaking development, false otherwise',
      '- photoSuggestionBn & photoSuggestionEn: a short note describing what kind of photo the admin should attach before publishing (e.g., "ঢাকা মেট্রোরেল স্টেশনের দৃশ্য" / "Dhaka metro rail station exterior").',
    ]
      .filter(Boolean)
      .join('\n\n');

    const responseSchema = {
      type: 'object',
      properties: {
        articles: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              headlineBn: { type: 'string' },
              headlineEn: { type: 'string' },
              subheadlineBn: { type: 'string' },
              subheadlineEn: { type: 'string' },
              summaryBn: { type: 'string' },
              summaryEn: { type: 'string' },
              contentBn: { type: 'string' },
              contentEn: { type: 'string' },
              categorySlug: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              seoTitle: { type: 'string' },
              seoDescription: { type: 'string' },
              seoKeywords: { type: 'string' },
              isFeatured: { type: 'boolean' },
              isBreaking: { type: 'boolean' },
              photoSuggestionBn: { type: 'string' },
              photoSuggestionEn: { type: 'string' },
            },
            required: [
              'headlineBn',
              'headlineEn',
              'summaryBn',
              'summaryEn',
              'contentBn',
              'contentEn',
              'categorySlug',
              'photoSuggestionBn',
              'photoSuggestionEn',
            ],
          },
        },
      },
      required: ['articles'],
    };

    let interaction;
    const candidateModels: Array<{
      model: string;
      thinkingLevel: 'minimal' | 'low';
      timeoutMs: number;
    }> = [
      { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', timeoutMs: 55000 },
      { model: 'gemini-helium', thinkingLevel: 'minimal', timeoutMs: 55000 },
      { model: 'gemini-4-hydrogen', thinkingLevel: 'low', timeoutMs: 55000 },
    ];
    let lastErr: unknown = null;

    for (const candidate of candidateModels) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        interaction = await Promise.race([
          ai.interactions.create({
            model: candidate.model,
            input: prompt,
            system_instruction: systemInstruction,
            generation_config: { thinking_level: candidate.thinkingLevel },
            store: false,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: responseSchema,
            },
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${candidate.model} timed out`)),
              candidate.timeoutMs
            );
          }),
        ]);
        break;
      } catch (err) {
        lastErr = err;
        console.warn(
          `[AI Desk] Model ${candidate.model} failed:`,
          err instanceof Error ? err.message : err
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (!interaction) {
      throw lastErr instanceof Error ? lastErr : new Error('AI news generation failed.');
    }

    const rawText = (interaction.output_text || '').trim();
    const jsonCleaned = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    let parsed: { articles?: Array<Record<string, unknown>> } = {};
    try {
      parsed = JSON.parse(jsonCleaned);
    } catch {
      const start = jsonCleaned.indexOf('{');
      const end = jsonCleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        parsed = JSON.parse(jsonCleaned.slice(start, end + 1));
      } else {
        throw new Error('AI returned an unexpected format. Please retry.');
      }
    }

    const items = Array.isArray(parsed.articles) ? parsed.articles : [];
    const nowIso = new Date().toISOString();

    const drafted: AiDraftedArticle[] = items.slice(0, count).map((item, idx) => {
      const rawCat = String(item.categorySlug || 'bangladesh').toLowerCase().trim();
      const categorySlug = VALID_CATEGORY_SLUGS.includes(rawCat) ? rawCat : 'bangladesh';
      const headlineBn = sanitizeNoReferencesText(String(item.headlineBn || '')).slice(0, 280);
      const headlineEn = sanitizeNoReferencesText(String(item.headlineEn || '')).slice(0, 280);
      const rawTags = Array.isArray(item.tags) ? item.tags : [];
      const cleanTags = rawTags
        .map((t) =>
          String(t)
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-|-$/g, '')
        )
        .filter(Boolean)
        .slice(0, 6);

      return {
        draftKey: `ai_${Date.now().toString(36)}_${idx}`,
        slug: makeSlug(headlineEn || `bangladesh-news-${idx + 1}`, idx),
        headlineBn,
        headlineEn,
        subheadlineBn: sanitizeNoReferencesText(String(item.subheadlineBn || '')).slice(0, 380),
        subheadlineEn: sanitizeNoReferencesText(String(item.subheadlineEn || '')).slice(0, 380),
        summaryBn: sanitizeNoReferencesText(String(item.summaryBn || '')).slice(0, 950),
        summaryEn: sanitizeNoReferencesText(String(item.summaryEn || '')).slice(0, 950),
        contentBn: sanitizeNoReferencesHtml(String(item.contentBn || '')).slice(0, 100000),
        contentEn: sanitizeNoReferencesHtml(String(item.contentEn || '')).slice(0, 100000),
        categorySlug,
        tags: cleanTags,
        seoTitle: sanitizeNoReferencesText(String(item.seoTitle || headlineEn || headlineBn)).slice(0, 175),
        seoDescription: sanitizeNoReferencesText(
          String(item.seoDescription || item.summaryEn || item.summaryBn || '')
        ).slice(0, 380),
        seoKeywords: sanitizeNoReferencesText(String(item.seoKeywords || cleanTags.join(', '))).slice(0, 380),
        isFeatured: Boolean(item.isFeatured),
        isBreaking: Boolean(item.isBreaking),
        photoSuggestionBn: sanitizeNoReferencesText(
          String(item.photoSuggestionBn || 'সংবাদের বিষয় অনুযায়ী একটি প্রাসঙ্গিক ছবি যুক্ত করুন')
        ).slice(0, 260),
        photoSuggestionEn: sanitizeNoReferencesText(
          String(item.photoSuggestionEn || 'Attach a relevant editorial photo matching this report')
        ).slice(0, 260),
        generatedAt: nowIso,
      };
    });

    aiState.config.lastRunAt = nowIso;
    aiState.config.nextRunAt = computeNextRunIso(nowIso, aiState.config.intervalHours, aiState.config.enabled);
    aiState.config.lastRunStatus = 'success';
    aiState.config.lastRunMessage = `${drafted.length} টি নতুন সংবাদ সংগ্রহ করা হয়েছে (পুরোনো অপ্রকাশিত ড্রাফট স্বয়ংক্রিয়ভাবে সরানো হয়েছে)।`;
    if (options?.persistToPending !== false && drafted.length > 0) {
      // Replace any previous unpublished drafts so stale news never piles up in waiting
      aiState.pendingDrafts = drafted.slice(0, 15);
    }
    saveAiState();

    return drafted;
  })();

  curationInFlight = runPromise;
  try {
    return await runPromise;
  } catch (err) {
    aiState.config.lastRunStatus = 'error';
    aiState.config.lastRunMessage = err instanceof Error ? err.message : 'AI curation failed.';
    saveAiState();
    throw err;
  } finally {
    curationInFlight = null;
  }
}

app.get('/api/ai-desk/status', (_req, res) => {
  pruneExpiredPendingDrafts();
  res.json({
    config: aiState.config,
    pendingCount: aiState.pendingDrafts.length,
  });
});

app.post('/api/ai-desk/config', (req, res) => {
  const { enabled, intervalHours, articlesPerRun, focusCategories } = req.body || {};
  if (typeof enabled === 'boolean') aiState.config.enabled = enabled;
  if (typeof intervalHours === 'number' && intervalHours >= 1 && intervalHours <= 72) {
    aiState.config.intervalHours = Math.round(intervalHours);
  }
  if (typeof articlesPerRun === 'number' && articlesPerRun >= 1 && articlesPerRun <= 8) {
    aiState.config.articlesPerRun = Math.round(articlesPerRun);
  }
  if (Array.isArray(focusCategories)) {
    const valid = focusCategories.filter((c) => typeof c === 'string' && VALID_CATEGORY_SLUGS.includes(c));
    if (valid.length > 0) aiState.config.focusCategories = valid;
  }
  aiState.config.nextRunAt = computeNextRunIso(
    aiState.config.lastRunAt,
    aiState.config.intervalHours,
    aiState.config.enabled
  );
  saveAiState();
  res.json({ config: aiState.config });
});

app.post('/api/ai-desk/curate', async (req, res) => {
  try {
    const { count, categories, existingHeadlines, async: runAsync } = req.body || {};
    const curateOptions = {
      count: typeof count === 'number' ? count : undefined,
      categories: Array.isArray(categories) ? categories : undefined,
      existingHeadlines: Array.isArray(existingHeadlines) ? existingHeadlines : undefined,
      persistToPending: true,
    };

    if (runAsync) {
      if (!curationInFlight) {
        aiState.config.lastRunStatus = 'running';
        aiState.config.lastRunMessage = null;
        saveAiState();
        runAiNewsCuration(curateOptions).catch((err) => {
          console.warn('[AI Desk] Background curate notice:', err instanceof Error ? err.message : err);
        });
      }
      res.status(202).json({
        started: true,
        config: aiState.config,
        pendingCount: aiState.pendingDrafts.length,
      });
      return;
    }

    const drafted = await runAiNewsCuration(curateOptions);
    console.log(`[AI Desk] Curated ${drafted.length} articles (pending=${aiState.pendingDrafts.length})`);
    res.json({
      articles: drafted,
      config: aiState.config,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'AI news curation failed.';
    console.error('[AI Desk] Curate error:', msg);
    res.status(500).json({ error: msg, config: aiState.config });
  }
});

app.get('/api/ai-desk/pending', (_req, res) => {
  pruneExpiredPendingDrafts();
  console.log(`[AI Desk] Pending fetched: ${aiState.pendingDrafts.length}`);
  res.json({
    articles: aiState.pendingDrafts,
    config: aiState.config,
  });
});

app.post('/api/ai-desk/ack-pending', (req, res) => {
  const { draftKeys } = (req.body || {}) as { draftKeys?: string[] };
  if (Array.isArray(draftKeys) && draftKeys.length > 0) {
    const ackSet = new Set(draftKeys);
    aiState.pendingDrafts = aiState.pendingDrafts.filter((d) => !ackSet.has(d.draftKey));
  } else {
    aiState.pendingDrafts = [];
  }
  saveAiState();
  res.json({
    pendingCount: aiState.pendingDrafts.length,
    config: aiState.config,
  });
});

app.post('/api/ai-desk/claim-pending', (_req, res) => {
  const claimed = [...aiState.pendingDrafts];
  aiState.pendingDrafts = [];
  saveAiState();
  res.json({
    articles: claimed,
    config: aiState.config,
  });
});

async function runScheduledAiBatchIfDue() {
  pruneExpiredPendingDrafts();
  if (!aiState.config.enabled || curationInFlight) return;

  const nowMs = Date.now();
  const lastMs = aiState.config.lastRunAt ? Date.parse(aiState.config.lastRunAt) : 0;
  const intervalMs = (aiState.config.intervalHours || 24) * 3600 * 1000;

  // If last run succeeded recently, wait full 24h interval
  if (lastMs > 0 && nowMs - lastMs < intervalMs) return;
  // Back off 30 minutes after a failed background attempt
  if (lastBackgroundAttemptMs > 0 && nowMs - lastBackgroundAttemptMs < 30 * 60 * 1000) return;

  lastBackgroundAttemptMs = nowMs;
  try {
    await runAiNewsCuration({ persistToPending: true });
  } catch (err) {
    console.warn(
      'Scheduled AI News Desk run skipped:',
      err instanceof Error ? err.message : String(err)
    );
  }
}

// Run initial AI batch 5s after boot if never completed yet, then check every 5 minutes for 24h schedule
if (!process.env.VERCEL) {
  setTimeout(() => {
    if (!aiState.config.lastRunAt && aiState.pendingDrafts.length === 0) {
      runScheduledAiBatchIfDue().catch(() => {});
    }
  }, 5000);

  setInterval(() => {
    runScheduledAiBatchIfDue().catch(() => {});
  }, 5 * 60 * 1000);
}


interface FeedArticleEntry {
  id: string;
  slug: string;
  headline: string;
  headlineBn: string;
  summary: string;
  contentHtml: string;
  featuredImage: string;
  categorySlug: string;
  authorName: string;
  language: 'bn' | 'en' | 'both';
  tags: string[];
  publishedAt: string;
  updatedAt: string;
}

function stripTagsToText(htmlOrText: string): string {
  return String(htmlOrText || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper to fetch published articles from Firestore REST API + archive mirror for Sitemaps, RSS & SSR HTML
async function fetchPublishedArticleSlugs(): Promise<FeedArticleEntry[]> {
  const bySlug = new Map<string, FeedArticleEntry>();

  try {
    const mirror = loadArchiveMirrorMap();
    for (const art of mirror.values()) {
      if (art.slug && (!art.status || art.status === 'published')) {
        const pubMs = Number(art.publishedAtMs || art.updatedAtMs || Date.now());
        const iso = new Date(pubMs).toISOString();
        const bnBody = typeof art.contentBn === 'string' ? art.contentBn : '';
        const enBody = typeof art.contentEn === 'string' ? art.contentEn : '';
        const hasBn = Boolean(art.headlineBn || bnBody);
        const hasEn = Boolean(art.headlineEn || enBody);
        bySlug.set(art.slug, {
          id: art.id || '',
          slug: art.slug,
          headline: art.headlineBn || art.headlineEn || art.slug,
          headlineBn: art.headlineBn || art.headlineEn || art.slug,
          summary: art.summaryBn || art.summaryEn || art.seoDescription || '',
          contentHtml: bnBody || enBody || '',
          featuredImage:
            art.featuredImage ||
            (Array.isArray(art.galleryImages) ? art.galleryImages[0] : '') ||
            extractYouTubeThumbServer(art.videoUrl) ||
            '',
          categorySlug: art.categorySlug || 'bangladesh',
          authorName: art.authorName || 'SOMOY REPORT Desk',
          language: hasBn && hasEn ? 'both' : hasEn && !hasBn ? 'en' : 'bn',
          tags: Array.isArray(art.tags) ? art.tags.filter(Boolean) : [],
          publishedAt: iso,
          updatedAt: new Date(Number(art.updatedAtMs || pubMs)).toISOString(),
        });
      }
    }
  } catch {
    // ignore archive mirror read failure
  }

  try {
    const projectId = firebaseConfig.projectId;
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(dbId)}/documents:runQuery?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}`;

    const body = {
      structuredQuery: {
        from: [{ collectionId: 'articles' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'status' },
            op: 'EQUAL',
            value: { stringValue: 'published' },
          },
        },
        orderBy: [{ field: { fieldPath: 'publishedAt' }, direction: 'DESCENDING' }],
        limit: 200,
      },
    };

    const resp = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      3000
    );

    if (resp.ok) {
      const rows = (await resp.json()) as Array<{
        document?: {
          name?: string;
          fields?: Record<
            string,
            {
              stringValue?: string;
              timestampValue?: string;
              arrayValue?: { values?: Array<{ stringValue?: string }> };
            }
          >;
          updateTime?: string;
        };
      }>;

      for (const r of rows) {
        const f = r.document?.fields;
        const slugVal = f?.slug?.stringValue;
        if (!f || !slugVal) continue;
        const docId = r.document?.name ? r.document.name.split('/').pop() || '' : '';
        const gallery = (f.galleryImages?.arrayValue?.values || [])
          .map((v) => v.stringValue || '')
          .filter(Boolean);
        const tags = (f.tags?.arrayValue?.values || [])
          .map((v) => v.stringValue || '')
          .filter(Boolean);
        const langRaw = f.language?.stringValue;
        const langNorm: 'bn' | 'en' | 'both' =
          langRaw === 'en' ? 'en' : langRaw === 'both' ? 'both' : 'bn';
        const contentHtml = f.contentBn?.stringValue || f.contentEn?.stringValue || '';

        bySlug.set(slugVal, {
          id: docId,
          slug: slugVal,
          headline: f.headlineBn?.stringValue || f.headlineEn?.stringValue || slugVal,
          headlineBn: f.headlineBn?.stringValue || f.headlineEn?.stringValue || slugVal,
          summary: f.summaryBn?.stringValue || f.summaryEn?.stringValue || f.seoDescription?.stringValue || '',
          contentHtml,
          featuredImage:
            f.featuredImage?.stringValue ||
            gallery[0] ||
            extractYouTubeThumbServer(f.videoUrl?.stringValue) ||
            '',
          categorySlug: f.categorySlug?.stringValue || 'bangladesh',
          authorName: f.authorName?.stringValue || 'SOMOY REPORT Desk',
          language: langNorm,
          tags,
          publishedAt: f.publishedAt?.timestampValue || new Date().toISOString(),
          updatedAt: r.document?.updateTime || new Date().toISOString(),
        });
      }
    }
  } catch {
    // keep mirror items
  }

  return Array.from(bySlug.values()).sort(
    (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
  );
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isInternalPreviewOriginHost(hostOrUrl: string): boolean {
  const cleaned = (hostOrUrl || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split(':')[0]
    .toLowerCase();
  if (!cleaned) return true;
  return (
    cleaned === 'localhost' ||
    cleaned === '127.0.0.1' ||
    cleaned === '[::1]' ||
    cleaned.endsWith('.run.app') ||
    cleaned.endsWith('.googleusercontent.com') ||
    cleaned.endsWith('.aistudio.google.com')
  );
}

function resolveBaseUrl(req: express.Request): string {
  const forwardedHost = (req.get('x-forwarded-host') || req.get('host') || '').trim();
  if (forwardedHost && !isInternalPreviewOriginHost(forwardedHost)) {
    const proto =
      (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim() || 'https';
    return `${proto}://${forwardedHost}`;
  }
  const explicitSite = (process.env.PUBLIC_SITE_URL || '').trim().replace(/\/+$/, '');
  if (explicitSite && /^https?:\/\//i.test(explicitSite)) {
    return explicitSite;
  }
  const configured = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && configured !== 'MY_APP_URL' && !isInternalPreviewOriginHost(configured)) {
    return configured;
  }
  return CANONICAL_DEFAULT_ORIGIN;
}

const DEFAULT_OG_IMAGE_PATH = '/assets/aistudio/6a3f0c59-c29a-4275-bc3a-3e3343a50608_8fc8e80b.png';

function extractYouTubeThumbServer(videoUrl?: string): string | null {
  const raw = (videoUrl || '').trim();
  if (!raw) return null;
  const match = raw.match(
    /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i
  );
  return match ? `https://img.youtube.com/vi/${match[1]}/hqdefault.jpg` : null;
}

function resolvePublicAssetUrl(rawImage: string | undefined, baseUrl: string): string {
  const trimmed = (rawImage || '').trim();
  if (trimmed && !trimmed.startsWith('data:') && !trimmed.startsWith('blob:')) {
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (trimmed.startsWith('//')) return `https:${trimmed}`;
    return `${baseUrl}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
  }
  return `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;
}

function escapeHtmlAttr(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

let cachedPortalSeoSettings: { token: string; fetchedAt: number } | null = null;

async function getGoogleSiteVerificationToken(): Promise<string> {
  const envToken = (process.env.GOOGLE_SITE_VERIFICATION || '').trim();
  if (cachedPortalSeoSettings && Date.now() - cachedPortalSeoSettings.fetchedAt < 60_000) {
    return cachedPortalSeoSettings.token || envToken;
  }
  try {
    const projectId = firebaseConfig.projectId;
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/settings/portal_config?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}`;
    const resp = await fetchWithTimeout(url, {}, 1800);
    if (resp.ok) {
      const json = (await resp.json()) as {
        fields?: { googleSiteVerification?: { stringValue?: string } };
      };
      const dbToken = (json.fields?.googleSiteVerification?.stringValue || '').trim();
      cachedPortalSeoSettings = { token: dbToken, fetchedAt: Date.now() };
      return dbToken || envToken;
    }
  } catch {
    // fallback gracefully
  }
  cachedPortalSeoSettings = { token: envToken, fetchedAt: Date.now() };
  return envToken;
}

interface SocialMetaPayload {
  title: string;
  description: string;
  image: string;
  url: string;
  type: 'website' | 'article';
  siteName: string;
  keywords?: string;
  publishedTime?: string;
  modifiedTime?: string;
  authorName?: string;
  categorySlug?: string;
  googleSiteVerification?: string;
  jsonLdScripts?: string[];
  crawlerBodyHtml?: string;
}

interface FirestoreRestDoc {
  name?: string;
  updateTime?: string;
  fields?: Record<
    string,
    {
      stringValue?: string;
      timestampValue?: string;
      arrayValue?: { values?: Array<{ stringValue?: string }> };
    }
  >;
}

function mapFirestoreDocToSocialArticle(docObj: FirestoreRestDoc): ArchivedNewsEntry | null {
  const f = docObj.fields;
  if (!f) return null;
  const status = f.status?.stringValue || '';
  if (status && status !== 'published') return null;
  const docId = docObj.name ? docObj.name.split('/').pop() || '' : '';
  const gallery = (f.galleryImages?.arrayValue?.values || [])
    .map((v) => v.stringValue || '')
    .filter(Boolean);
  const tags = (f.tags?.arrayValue?.values || [])
    .map((v) => v.stringValue || '')
    .filter(Boolean);
  const pubMs = f.publishedAt?.timestampValue ? Date.parse(f.publishedAt.timestampValue) : Date.now();
  const updMs = docObj.updateTime ? Date.parse(docObj.updateTime) : pubMs;

  return {
    id: docId,
    slug: f.slug?.stringValue || '',
    status,
    headlineBn: f.headlineBn?.stringValue || '',
    headlineEn: f.headlineEn?.stringValue || '',
    summaryBn: f.summaryBn?.stringValue || '',
    summaryEn: f.summaryEn?.stringValue || '',
    contentBn: f.contentBn?.stringValue || '',
    contentEn: f.contentEn?.stringValue || '',
    seoTitle: f.seoTitle?.stringValue || '',
    seoDescription: f.seoDescription?.stringValue || '',
    seoKeywords: f.seoKeywords?.stringValue || '',
    featuredImage: f.featuredImage?.stringValue || '',
    galleryImages: gallery,
    videoUrl: f.videoUrl?.stringValue || '',
    categorySlug: f.categorySlug?.stringValue || 'bangladesh',
    authorName: f.authorName?.stringValue || 'SOMOY REPORT Desk',
    tags,
    publishedAtMs: Number.isFinite(pubMs) ? pubMs : Date.now(),
    updatedAtMs: Number.isFinite(updMs) ? updMs : Date.now(),
  };
}

async function findPublishedArticleForMeta(params: {
  articleId?: string;
  slug?: string;
}): Promise<ArchivedNewsEntry | null> {
  const cleanId = (params.articleId || '').trim();
  const cleanSlug = (params.slug || '').trim().toLowerCase();
  if (!cleanId && !cleanSlug) return null;

  const mirror = loadArchiveMirrorMap();
  if (cleanId && mirror.has(cleanId)) {
    const entry = mirror.get(cleanId)!;
    if (!entry.status || entry.status === 'published') return entry;
  }
  if (cleanSlug) {
    for (const art of mirror.values()) {
      if ((art.slug || '').toLowerCase() === cleanSlug && (!art.status || art.status === 'published')) {
        return art;
      }
    }
  }

  const projectId = firebaseConfig.projectId;
  const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
  const keyParam = `key=${encodeURIComponent(firebaseConfig.apiKey)}`;

  const fetchDocById = async (docId: string): Promise<ArchivedNewsEntry | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        projectId
      )}/databases/${encodeURIComponent(dbId)}/documents/articles/${encodeURIComponent(docId)}?${keyParam}`;
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) return null;
      const docJson = (await resp.json()) as FirestoreRestDoc;
      return mapFirestoreDocToSocialArticle(docJson);
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const fetchDocBySlug = async (slugValue: string): Promise<ArchivedNewsEntry | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        projectId
      )}/databases/${encodeURIComponent(dbId)}/documents:runQuery?${keyParam}`;
      const resp = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'articles' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  {
                    fieldFilter: {
                      field: { fieldPath: 'status' },
                      op: 'EQUAL',
                      value: { stringValue: 'published' },
                    },
                  },
                  {
                    fieldFilter: {
                      field: { fieldPath: 'slug' },
                      op: 'EQUAL',
                      value: { stringValue: slugValue },
                    },
                  },
                ],
              },
            },
            limit: 1,
          },
        }),
      });
      if (!resp.ok) return null;
      const rows = (await resp.json()) as Array<{ document?: FirestoreRestDoc }>;
      const firstDoc = rows.find((r) => r.document)?.document;
      return firstDoc ? mapFirestoreDocToSocialArticle(firstDoc) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  if (cleanId) {
    const byId = await fetchDocById(cleanId);
    if (byId) return byId;
  }
  if (cleanSlug || cleanId) {
    return await fetchDocBySlug(cleanSlug || cleanId);
  }
  return null;
}

async function resolveRequestSocialMeta(req: express.Request): Promise<SocialMetaPayload> {
  const baseUrl = resolveBaseUrl(req);
  const reqPath = (req.path || '/').trim();
  const qId = typeof req.query.n === 'string' ? req.query.n : typeof req.query.p === 'string' ? req.query.p : '';

  let lookupId = '';
  let lookupSlug = '';
  if (reqPath.startsWith('/n/')) {
    lookupId = decodeURIComponent(reqPath.slice(3).replace(/\/+$/, ''));
  } else if (reqPath === '/' && qId.trim()) {
    lookupId = qId.trim();
  } else if (reqPath.startsWith('/article/')) {
    lookupSlug = decodeURIComponent(reqPath.slice(9).replace(/\/+$/, ''));
  }

  const googleSiteVerification = await getGoogleSiteVerificationToken();
  const logoUrl = `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;

  const orgSchema = {
    '@context': 'https://schema.org',
    '@type': 'NewsMediaOrganization',
    name: 'SOMOY REPORT – সময় রিপোর্ট',
    url: baseUrl,
    logo: { '@type': 'ImageObject', url: logoUrl },
  };

  const defaultMeta: SocialMetaPayload = {
    siteName: 'SOMOY REPORT – সময় রিপোর্ট',
    title: 'SOMOY REPORT – সময় রিপোর্ট | International Bilingual News Portal',
    description:
      'Independent international news portal delivering verified reporting from Bangladesh and around the world in Bengali and English.',
    image: logoUrl,
    url: `${baseUrl}${reqPath === '/' ? '/' : reqPath}`,
    type: 'website',
    googleSiteVerification,
    jsonLdScripts: [JSON.stringify(orgSchema)],
  };

  if (!lookupId && !lookupSlug) {
    if (reqPath === '/' || reqPath.startsWith('/category/')) {
      const catSlug = reqPath.startsWith('/category/')
        ? decodeURIComponent(reqPath.slice(10).replace(/\/+$/, ''))
        : '';
      const latest = (await fetchPublishedArticleSlugs().catch(() => []))
        .filter((a) => !catSlug || catSlug === 'latest' || a.categorySlug === catSlug)
        .slice(0, 25);
      const websiteSchema = {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: defaultMeta.siteName,
        url: baseUrl,
        potentialAction: {
          '@type': 'SearchAction',
          target: `${baseUrl}/search?q={search_term_string}`,
          'query-input': 'required name=search_term_string',
        },
      };
      defaultMeta.jsonLdScripts = [JSON.stringify(orgSchema), JSON.stringify(websiteSchema)];
      if (latest.length > 0) {
        const listItems = latest
          .map(
            (a) =>
              `<li><article><h2><a href="${escapeHtmlAttr(`${baseUrl}/article/${encodeURIComponent(a.slug)}`)}">${escapeHtmlText(a.headline)}</a></h2><p>${escapeHtmlText(a.summary)}</p><time datetime="${escapeHtmlAttr(a.publishedAt)}">${escapeHtmlText(a.publishedAt)}</time></article></li>`
          )
          .join('');
        defaultMeta.crawlerBodyHtml = `<main aria-label="Latest News"><h1>${escapeHtmlText(
          catSlug ? `${catSlug} - ${defaultMeta.siteName}` : defaultMeta.siteName
        )}</h1><p>${escapeHtmlText(defaultMeta.description)}</p><ul>${listItems}</ul></main>`;
      }
    }
    return defaultMeta;
  }

  const art = await findPublishedArticleForMeta({ articleId: lookupId, slug: lookupSlug });
  if (!art) {
    return defaultMeta;
  }

  const headline = String(art.headlineBn || art.headlineEn || art.seoTitle || defaultMeta.title).trim();
  const summary = String(art.summaryBn || art.summaryEn || art.seoDescription || defaultMeta.description)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);
  const rawImg =
    art.featuredImage ||
    (Array.isArray(art.galleryImages) ? art.galleryImages[0] : '') ||
    extractYouTubeThumbServer(art.videoUrl) ||
    '';
  const resolvedImage = resolvePublicAssetUrl(rawImg, baseUrl);
  // Canonical URL MUST match sitemap.xml (/article/:slug)
  const canonicalPath = art.slug
    ? `/article/${encodeURIComponent(art.slug)}`
    : art.id
    ? `/n/${encodeURIComponent(art.id)}`
    : reqPath;
  const canonicalUrl = `${baseUrl}${canonicalPath}`;
  const publishedIso = art.publishedAtMs
    ? new Date(Number(art.publishedAtMs)).toISOString()
    : new Date().toISOString();
  const modifiedIso = art.updatedAtMs
    ? new Date(Number(art.updatedAtMs)).toISOString()
    : publishedIso;
  const authorName = String(art.authorName || 'SOMOY REPORT Desk').trim();
  const categorySlug = String(art.categorySlug || 'bangladesh').trim();
  const tags = Array.isArray(art.tags) ? art.tags.filter(Boolean) : [];
  const keywords = String(art.seoKeywords || tags.join(', ') || '').trim();
  const bodyPlain = stripTagsToText(
    String(art.contentBn || art.contentEn || summary || headline)
  ).slice(0, 5000);

  const newsArticleSchema = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl,
    },
    headline,
    description: summary || defaultMeta.description,
    image: [resolvedImage],
    datePublished: publishedIso,
    dateModified: modifiedIso,
    inLanguage: 'bn',
    articleSection: categorySlug,
    keywords: keywords || undefined,
    isAccessibleForFree: true,
    author: [{ '@type': 'Person', name: authorName }],
    publisher: orgSchema,
  };

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
      { '@type': 'ListItem', position: 2, name: categorySlug, item: `${baseUrl}/category/${encodeURIComponent(categorySlug)}` },
      { '@type': 'ListItem', position: 3, name: headline, item: canonicalUrl },
    ],
  };

  const crawlerBodyHtml = `<main><article><h1>${escapeHtmlText(headline)}</h1><p>${escapeHtmlText(
    summary
  )}</p><div><span>${escapeHtmlText(authorName)}</span> · <time datetime="${escapeHtmlAttr(
    publishedIso
  )}">${escapeHtmlText(publishedIso)}</time></div><img src="${escapeHtmlAttr(
    resolvedImage
  )}" alt="${escapeHtmlAttr(headline)}" /><div><p>${escapeHtmlText(bodyPlain)}</p></div></article></main>`;

  return {
    siteName: defaultMeta.siteName,
    title: `${headline} | SOMOY REPORT`,
    description: summary || defaultMeta.description,
    image: resolvedImage,
    url: canonicalUrl,
    type: 'article',
    keywords,
    publishedTime: publishedIso,
    modifiedTime: modifiedIso,
    authorName,
    categorySlug,
    googleSiteVerification,
    jsonLdScripts: [
      JSON.stringify(orgSchema),
      JSON.stringify(newsArticleSchema),
      JSON.stringify(breadcrumbSchema),
    ],
    crawlerBodyHtml,
  };
}

function inferOgImageMime(imageUrl: string): string {
  const lower = imageUrl.toLowerCase().split('?')[0];
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function injectSocialMetaIntoHtml(html: string, meta: SocialMetaPayload): string {
  const escTitle = escapeHtmlAttr(meta.title);
  const escDesc = escapeHtmlAttr(meta.description);
  const escImg = escapeHtmlAttr(meta.image);
  const escUrl = escapeHtmlAttr(meta.url);
  const escSite = escapeHtmlAttr(meta.siteName);
  const escType = escapeHtmlAttr(meta.type);

  const upsertTag = (
    source: string,
    pattern: RegExp,
    replacement: string
  ): string => {
    if (pattern.test(source)) {
      return source.replace(pattern, replacement);
    }
    return source.replace('</head>', `    ${replacement}\n  </head>`);
  };

  let out = html;
  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escTitle}</title>`);
  out = upsertTag(
    out,
    /<meta\b[^>]*\bname=["']description["'][^>]*>/i,
    `<meta name="description" content="${escDesc}" />`
  );
  if (meta.googleSiteVerification) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bname=["']google-site-verification["'][^>]*>/i,
      `<meta name="google-site-verification" content="${escapeHtmlAttr(meta.googleSiteVerification)}" />`
    );
  }
  if (meta.keywords) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bname=["']keywords["'][^>]*>/i,
      `<meta name="keywords" content="${escapeHtmlAttr(meta.keywords)}" />`
    );
    if (meta.type === 'article') {
      out = upsertTag(
        out,
        /<meta\b[^>]*\bname=["']news_keywords["'][^>]*>/i,
        `<meta name="news_keywords" content="${escapeHtmlAttr(meta.keywords)}" />`
      );
    }
  }
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:site_name["'][^>]*>/i,
    `<meta property="og:site_name" content="${escSite}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:type["'][^>]*>/i,
    `<meta property="og:type" content="${escType}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:title["'][^>]*>/i,
    `<meta property="og:title" content="${escTitle}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:description["'][^>]*>/i,
    `<meta property="og:description" content="${escDesc}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:url["'][^>]*>/i,
    `<meta property="og:url" content="${escUrl}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image["'][^>]*>/i,
    `<meta property="og:image" content="${escImg}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image:secure_url["'][^>]*>/i,
    `<meta property="og:image:secure_url" content="${escImg}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image:type["'][^>]*>/i,
    `<meta property="og:image:type" content="${inferOgImageMime(meta.image)}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image:width["'][^>]*>/i,
    `<meta property="og:image:width" content="1200" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image:height["'][^>]*>/i,
    `<meta property="og:image:height" content="630" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bproperty=["']og:image:alt["'][^>]*>/i,
    `<meta property="og:image:alt" content="${escTitle}" />`
  );
  if (meta.publishedTime) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bproperty=["']article:published_time["'][^>]*>/i,
      `<meta property="article:published_time" content="${escapeHtmlAttr(meta.publishedTime)}" />`
    );
  }
  if (meta.modifiedTime) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bproperty=["']article:modified_time["'][^>]*>/i,
      `<meta property="article:modified_time" content="${escapeHtmlAttr(meta.modifiedTime)}" />`
    );
  }
  if (meta.authorName) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bproperty=["']article:author["'][^>]*>/i,
      `<meta property="article:author" content="${escapeHtmlAttr(meta.authorName)}" />`
    );
  }
  if (meta.categorySlug) {
    out = upsertTag(
      out,
      /<meta\b[^>]*\bproperty=["']article:section["'][^>]*>/i,
      `<meta property="article:section" content="${escapeHtmlAttr(meta.categorySlug)}" />`
    );
  }
  out = upsertTag(
    out,
    /<link\b[^>]*\brel=["']canonical["'][^>]*>/i,
    `<link rel="canonical" href="${escUrl}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bname=["']twitter:title["'][^>]*>/i,
    `<meta name="twitter:title" content="${escTitle}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bname=["']twitter:description["'][^>]*>/i,
    `<meta name="twitter:description" content="${escDesc}" />`
  );
  out = upsertTag(
    out,
    /<meta\b[^>]*\bname=["']twitter:image["'][^>]*>/i,
    `<meta name="twitter:image" content="${escImg}" />`
  );

  if (Array.isArray(meta.jsonLdScripts) && meta.jsonLdScripts.length > 0) {
    const ldTags = meta.jsonLdScripts
      .map(
        (jsonStr) =>
          `<script type="application/ld+json" data-ssr-jsonld="true">${jsonStr.replace(/<\//g, '<\\/')}</script>`
      )
      .join('\n    ');
    out = out.replace('</head>', `    ${ldTags}\n  </head>`);
  }

  if (meta.crawlerBodyHtml) {
    out = out.replace(/<div\s+id=["']root["']\s*>\s*<\/div>/i, `<div id="root">${meta.crawlerBodyHtml}</div>`);
  }

  return out;
}

app.get('/robots.txt', (req, res) => {
  const baseUrl = resolveBaseUrl(req);
  res.type('text/plain').send(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /unsubscribe',
      `Sitemap: ${baseUrl}/sitemap.xml`,
      `Sitemap: ${baseUrl}/news-sitemap.xml`,
      `# RSS Feed: ${baseUrl}/rss.xml`,
    ].join('\n')
  );
});

app.get('/sitemap.xml', async (req, res) => {
  const baseUrl = resolveBaseUrl(req);
  const articles = await fetchPublishedArticleSlugs();
  const staticUrls = [
    '/',
    '/category/latest',
    '/category/bangladesh',
    '/category/politics',
    '/category/international',
    '/category/economy',
    '/category/sports',
    '/category/technology',
    '/category/entertainment',
    '/search',
    '/page/about',
    '/page/contact',
    '/page/editorial-policy',
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${staticUrls
  .map(
    (u) => `  <url>
    <loc>${escapeXml(baseUrl + u)}</loc>
    <changefreq>${u === '/' || u.startsWith('/category/') ? 'hourly' : 'daily'}</changefreq>
  </url>`
  )
  .join('\n')}
${articles
  .map((a) => {
    const imgUrl = resolvePublicAssetUrl(a.featuredImage, baseUrl);
    return `  <url>
    <loc>${escapeXml(`${baseUrl}/article/${encodeURIComponent(a.slug)}`)}</loc>
    <lastmod>${escapeXml(a.updatedAt)}</lastmod>
    <changefreq>hourly</changefreq>
    <image:image>
      <image:loc>${escapeXml(imgUrl)}</image:loc>
      <image:title>${escapeXml(a.headline)}</image:title>
    </image:image>
  </url>`;
  })
  .join('\n')}
</urlset>`;

  res.setHeader('Cache-Control', 'public, max-age=120');
  res.type('application/xml; charset=utf-8').send(xml);
});

app.get('/news-sitemap.xml', async (req, res) => {
  const baseUrl = resolveBaseUrl(req);
  const allArticles = await fetchPublishedArticleSlugs();
  const cutoffMs = Date.now() - 48 * 3600 * 1000;
  const fresh48h = allArticles.filter((a) => Date.parse(a.publishedAt) >= cutoffMs);
  const articles = (fresh48h.length > 0 ? fresh48h : allArticles.slice(0, 30)).slice(0, 1000);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${articles
  .map((a) => {
    const imgUrl = resolvePublicAssetUrl(a.featuredImage, baseUrl);
    const newsLang = a.language === 'en' ? 'en' : 'bn';
    const kw = a.tags.length > 0 ? `\n      <news:keywords>${escapeXml(a.tags.slice(0, 8).join(', '))}</news:keywords>` : '';
    return `  <url>
    <loc>${escapeXml(`${baseUrl}/article/${encodeURIComponent(a.slug)}`)}</loc>
    <news:news>
      <news:publication>
        <news:name>SOMOY REPORT</news:name>
        <news:language>${newsLang}</news:language>
      </news:publication>
      <news:publication_date>${escapeXml(a.publishedAt)}</news:publication_date>
      <news:title>${escapeXml(a.headline)}</news:title>${kw}
    </news:news>
    <image:image>
      <image:loc>${escapeXml(imgUrl)}</image:loc>
      <image:title>${escapeXml(a.headline)}</image:title>
    </image:image>
  </url>`;
  })
  .join('\n')}
</urlset>`;

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.type('application/xml; charset=utf-8').send(xml);
});

app.get(['/rss.xml', '/feed.xml'], async (req, res) => {
  const baseUrl = resolveBaseUrl(req);
  const articles = (await fetchPublishedArticleSlugs()).slice(0, 60);
  const lastBuild = articles[0]?.publishedAt ? new Date(articles[0].publishedAt).toUTCString() : new Date().toUTCString();

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
     xmlns:atom="http://www.w3.org/2005/Atom"
     xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>SOMOY REPORT – সময় রিপোর্ট</title>
    <link>${escapeXml(baseUrl)}/</link>
    <description>Independent international news portal delivering verified reporting from Bangladesh and around the world in Bengali and English.</description>
    <language>bn</language>
    <lastBuildDate>${escapeXml(lastBuild)}</lastBuildDate>
    <atom:link href="${escapeXml(baseUrl)}/rss.xml" rel="self" type="application/rss+xml" />
    <atom:link href="https://pubsubhubbub.appspot.com/" rel="hub" />
${articles
  .map((a) => {
    const link = `${baseUrl}/article/${encodeURIComponent(a.slug)}`;
    const imgUrl = resolvePublicAssetUrl(a.featuredImage, baseUrl);
    const imgMime = inferOgImageMime(imgUrl);
    const pubDate = new Date(a.publishedAt).toUTCString();
    const safeCdataBody = (a.contentHtml || `<p>${escapeHtmlText(a.summary || a.headline)}</p>`).replace(
      /\]\]>/g,
      ']]]]><![CDATA[>'
    );
    const richHtml = `<p><img src="${escapeHtmlAttr(imgUrl)}" alt="${escapeHtmlAttr(a.headline)}" /></p>${safeCdataBody}`;
    return `    <item>
      <title>${escapeXml(a.headline)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <category>${escapeXml(a.categorySlug)}</category>
      <dc:creator>${escapeXml(a.authorName)}</dc:creator>
      <description>${escapeXml(a.summary || a.headline)}</description>
      <content:encoded><![CDATA[${richHtml}]]></content:encoded>
      <media:content url="${escapeXml(imgUrl)}" medium="image" type="${escapeXml(imgMime)}" width="1200" height="630" />
      <enclosure url="${escapeXml(imgUrl)}" length="0" type="${escapeXml(imgMime)}" />
    </item>`;
  })
  .join('\n')}
  </channel>
</rss>`;

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.type('application/rss+xml; charset=utf-8').send(xml);
});

function isHtmlPageRequest(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  const p = req.path || '/';
  if (
    p.startsWith('/api/') ||
    p.startsWith('/uploads/') ||
    p.startsWith('/src/') ||
    p.startsWith('/@') ||
    p.startsWith('/node_modules/') ||
    p.startsWith('/assets/')
  ) {
    return false;
  }
  if (/\.[a-z0-9]{2,6}$/i.test(p)) return false;
  const accept = String(req.get('accept') || '');
  const ua = String(req.get('user-agent') || '');
  return (
    accept.includes('text/html') ||
    /Googlebot|Google-InspectionTool|Feedfetcher-Google|bingbot|Applebot|AdsBot-Google|Mediapartners-Google|DuckDuckBot|YandexBot|facebookexternalhit|Facebot|WhatsApp|Twitterbot|LinkedInBot|TelegramBot|Slackbot|Discordbot/i.test(ua)
  );
}

let cachedProdIndexHtml: string | null = null;

async function loadProdIndexHtml(distPath: string): Promise<string> {
  if (cachedProdIndexHtml) return cachedProdIndexHtml;

  const candidates = [
    path.join(distPath, 'index.html'),
    path.resolve(process.cwd(), 'dist', 'index.html'),
    path.resolve(CURRENT_DIR, '..', 'dist', 'index.html'),
    path.resolve(CURRENT_DIR, 'dist', 'index.html'),
  ];

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        cachedProdIndexHtml = fs.readFileSync(filePath, 'utf-8');
        return cachedProdIndexHtml;
      }
    } catch {
      // continue to next candidate
    }
  }

  try {
    const resp = await fetch(`${CANONICAL_DEFAULT_ORIGIN}/index.html`, {
      headers: { Accept: 'text/html' },
    });
    if (resp.ok) {
      const html = await resp.text();
      if (html && html.includes('<div id="root">')) {
        cachedProdIndexHtml = html;
        return html;
      }
    }
  } catch {
    // ignore network fallback failure
  }

  return `<!doctype html>
<html lang="bn">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>SOMOY REPORT – সময় রিপোর্ট</title>
    <meta name="description" content="Independent international news portal delivering verified reporting from Bangladesh and around the world in Bengali and English." />
    <meta property="og:site_name" content="SOMOY REPORT – সময় রিপোর্ট" />
    <meta property="og:title" content="SOMOY REPORT – সময় রিপোর্ট" />
    <meta property="og:description" content="Independent international news portal delivering verified reporting from Bangladesh and around the world in Bengali and English." />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${CANONICAL_DEFAULT_ORIGIN}/" />
    <meta property="og:image" content="${CANONICAL_DEFAULT_ORIGIN}/assets/aistudio/6a3f0c59-c29a-4275-bc3a-3e3343a50608_8fc8e80b.png" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <link rel="canonical" href="${CANONICAL_DEFAULT_ORIGIN}/" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="SOMOY REPORT – সময় রিপোর্ট" />
    <meta name="twitter:description" content="Independent international news portal delivering verified reporting from Bangladesh and around the world in Bengali and English." />
    <meta name="twitter:image" content="${CANONICAL_DEFAULT_ORIGIN}/assets/aistudio/6a3f0c59-c29a-4275-bc3a-3e3343a50608_8fc8e80b.png" />
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;
}

function registerProductionSpaHandler(targetApp: express.Express) {
  const distPath = path.resolve(APP_ROOT, 'dist');
  targetApp.get('/version.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    const versionFile = path.join(distPath, 'version.json');
    if (fs.existsSync(versionFile)) {
      res.type('application/json').sendFile(versionFile);
      return;
    }
    res.json({
      buildId: process.env.VERCEL_GIT_COMMIT_SHA || 'live',
      builtAt: new Date().toISOString(),
    });
  });

  if (fs.existsSync(distPath)) {
    targetApp.use(
      express.static(distPath, {
        index: false,
        maxAge: '7d',
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            base === 'sw.js' ||
            base.startsWith('workbox-') ||
            base === 'version.json' ||
            base === 'manifest.webmanifest'
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('CDN-Cache-Control', 'no-store');
            res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
          }
        },
      })
    );
  }

  targetApp.get('*', async (req, res) => {
    try {
      const [rawHtml, socialMeta] = await Promise.all([
        loadProdIndexHtml(distPath),
        resolveRequestSocialMeta(req),
      ]);
      const finalHtml = injectSocialMetaIntoHtml(rawHtml, socialMeta);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'no-store');
      res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
      res.send(finalHtml);
    } catch {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('CDN-Cache-Control', 'no-store');
        res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    }
  });
}

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const httpServer = http.createServer(app);

  if (!isProd) {
    const vitePkg = 'vite';
    const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkg);
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
        ws: { server: httpServer },
      },
      appType: 'spa',
    });

    app.use(async (req, res, next) => {
      if (!isHtmlPageRequest(req)) {
        next();
        return;
      }
      try {
        const indexPath = path.resolve(APP_ROOT, 'index.html');
        const template = fs.readFileSync(indexPath, 'utf-8');
        const [transformed, socialMeta] = await Promise.all([
          vite.transformIndexHtml(req.originalUrl, template),
          resolveRequestSocialMeta(req),
        ]);
        const finalHtml = injectSocialMetaIntoHtml(transformed, socialMeta);
        res
          .status(200)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
          })
          .end(finalHtml);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    registerProductionSpaHandler(app);
  }

  if (typeof PORT === 'number') {
    httpServer.listen(PORT, '0.0.0.0', () => {
      console.log(`SOMOY REPORT server listening on http://0.0.0.0:${PORT}`);
    });
  } else {
    httpServer.listen(PORT, () => {
      console.log(`SOMOY REPORT server listening on socket ${PORT}`);
    });
  }
}

if (process.env.VERCEL) {
  registerProductionSpaHandler(app);
} else {
  startServer();
}

export default app;
