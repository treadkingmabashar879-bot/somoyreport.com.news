import { useCallback, useEffect, useRef, useState } from 'react';
import { collection, limit, onSnapshot, query } from 'firebase/firestore';
import Hls from 'hls.js';
import { ExternalLink, Maximize2, Minimize2, Radio, User, Volume2, VolumeX } from 'lucide-react';
import { db } from '../lib/firebase';
import { useResolvedMediaSrc } from '../lib/mediaBlobResolver';
import { isSafeUrl } from '../lib/sanitize';
import { classifyVideoSource, normalizeStreamUrl } from '../lib/videoUtils';
import type { LanguageCode, LiveStreamConfig } from '../types/news';

interface LiveBroadcastBannerProps {
  stream: LiveStreamConfig;
  lang: LanguageCode;
}

interface PlaylistSegment {
  seq: number;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
}

interface QueuedSegment {
  seq: number;
  objectUrl: string;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binStr = atob(base64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'video/webm' });
}

function toTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && val !== null && 'toMillis' in val && typeof (val as { toMillis: unknown }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'object' && val !== null && 'seconds' in val) {
    return Number((val as { seconds: number }).seconds || 0) * 1000;
  }
  return 0;
}

function appendEmbedAutoplayParams(embedSrc: string, muted: boolean): string {
  const sep = embedSrc.includes('?') ? '&' : '?';
  if (embedSrc.includes('youtube.com/embed/')) {
    return `${embedSrc}${sep}autoplay=1&mute=${muted ? '1' : '0'}&playsinline=1&rel=0`;
  }
  if (embedSrc.includes('facebook.com/plugins/video.php')) {
    return `${embedSrc}${sep}autoplay=true&muted=${muted ? 'true' : 'false'}`;
  }
  return `${embedSrc}${sep}autoplay=1`;
}

export function LiveBroadcastBanner({ stream, lang }: LiveBroadcastBannerProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [muted, setMuted] = useState(true);

  const title =
    lang === 'bn'
      ? stream.titleBn || stream.titleEn || 'সরাসরি সম্প্রচার'
      : stream.titleEn || stream.titleBn || 'Live Broadcast';

  const normalizedStreamUrl = normalizeStreamUrl(stream.streamUrl);
  const classified = classifyVideoSource(normalizedStreamUrl);

  // Resolved URL for library MP4/WebM/IndexedDB media or direct MP4 URL
  const directMedia = useResolvedMediaSrc(
    stream.mode === 'library_video' ||
      (stream.mode === 'stream_url' && classified.kind === 'native')
      ? classified.kind === 'native'
        ? classified.src
        : normalizedStreamUrl
      : null
  );

  // HLS video ref & lifecycle
  const hlsVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsSrc =
    stream.mode === 'stream_url' && classified.kind === 'hls' ? classified.src : '';

  useEffect(() => {
    if (!hlsSrc || collapsed || !hlsVideoRef.current) return;
    const videoEl = hlsVideoRef.current;

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
      });
      hls.loadSource(hlsSrc);
      hls.attachMedia(videoEl);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        videoEl.muted = muted;
        void videoEl.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            hls.destroy();
          }
        }
      });
      return () => {
        hls.destroy();
      };
    } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = hlsSrc;
      videoEl.muted = muted;
      void videoEl.play().catch(() => {});
    }
    return undefined;
  }, [hlsSrc, collapsed, muted]);

  // Direct MP4 / library video ref mute sync
  const nativeVideoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (nativeVideoRef.current) {
      nativeVideoRef.current.muted = muted;
    }
  }, [muted]);

  // Direct Camera / Screen Live Segment Relay player state
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);
  const segmentQueueRef = useRef<QueuedSegment[]>([]);
  const lastFetchedSeqRef = useRef<number>(0);
  const firestoreDeliveredRef = useRef<boolean>(false);
  const playingUrlRef = useRef<string | null>(null);
  const [cameraWaiting, setCameraWaiting] = useState(true);

  const cleanupCameraBuffers = useCallback(() => {
    if (playingUrlRef.current) {
      URL.revokeObjectURL(playingUrlRef.current);
      playingUrlRef.current = null;
    }
    for (const item of segmentQueueRef.current) {
      URL.revokeObjectURL(item.objectUrl);
    }
    segmentQueueRef.current = [];
    lastFetchedSeqRef.current = 0;
    firestoreDeliveredRef.current = false;
  }, []);

  const playNextCameraSegment = useCallback(() => {
    const vid = cameraVideoRef.current;
    if (!vid) return;
    const next = segmentQueueRef.current.shift();
    if (!next) {
      setCameraWaiting(true);
      return;
    }
    if (playingUrlRef.current) {
      URL.revokeObjectURL(playingUrlRef.current);
    }
    playingUrlRef.current = next.objectUrl;
    setCameraWaiting(false);
    vid.src = next.objectUrl;
    vid.muted = muted;
    void vid.play().catch(() => {
      vid.muted = true;
      setMuted(true);
      void vid.play().catch(() => {});
    });
  }, [muted]);

  useEffect(() => {
    if (cameraVideoRef.current) {
      cameraVideoRef.current.muted = muted;
    }
  }, [muted]);

  useEffect(() => {
    if (stream.mode !== 'camera' || !stream.isLive || collapsed) {
      cleanupCameraBuffers();
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const streamStartMs = toTimestampMs(stream.startedAt) || toTimestampMs(stream.updatedAt);
    setCameraWaiting(true);

    const enqueueObjectUrl = (seq: number, objectUrl: string) => {
      segmentQueueRef.current.push({ seq, objectUrl });
      while (segmentQueueRef.current.length > 5) {
        const dropped = segmentQueueRef.current.shift();
        if (dropped) URL.revokeObjectURL(dropped.objectUrl);
      }
      const vid = cameraVideoRef.current;
      if (vid && (vid.paused || vid.ended || !playingUrlRef.current)) {
        playNextCameraSegment();
      }
    };

    // Primary: real-time Firestore segments subscription (works seamlessly across Vercel instances & devices)
    const unsubSegments = onSnapshot(
      query(collection(db, 'live_streams', 'main', 'segments'), limit(8)),
      (snap) => {
        if (cancelled) return;
        const rows = snap.docs
          .map((d) => d.data() as {
            seq?: number;
            mimeType?: string;
            dataBase64?: string;
            updatedAt?: unknown;
          })
          .filter((row) => typeof row.seq === 'number' && typeof row.dataBase64 === 'string' && row.dataBase64.length > 0)
          .filter((row) => {
            if (!streamStartMs) return true;
            const segMs = toTimestampMs(row.updatedAt);
            return !segMs || segMs >= streamStartMs - 10_000;
          })
          .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));

        if (rows.length === 0) return;

        const unseen =
          lastFetchedSeqRef.current === 0
            ? rows.slice(-2)
            : rows.filter((r) => Number(r.seq || 0) > lastFetchedSeqRef.current);

        for (const seg of unseen) {
          const seqNum = Number(seg.seq || 0);
          if (!seqNum || seqNum <= lastFetchedSeqRef.current) continue;
          try {
            const blob = base64ToBlob(seg.dataBase64!, seg.mimeType || 'video/webm');
            if (blob.size === 0) continue;
            firestoreDeliveredRef.current = true;
            lastFetchedSeqRef.current = seqNum;
            enqueueObjectUrl(seqNum, URL.createObjectURL(blob));
          } catch {
            // skip malformed chunk
          }
        }
      },
      () => {
        // fallback HTTP polling below handles delivery if snapshot listener is blocked
      }
    );

    // Secondary: HTTP relay polling for single-container localhost setups
    const pollPlaylist = async () => {
      if (cancelled || firestoreDeliveredRef.current) return;
      try {
        const res = await fetch('/api/live/playlist', { cache: 'no-store' });
        if (res.ok && !firestoreDeliveredRef.current) {
          const data = (await res.json()) as {
            active?: boolean;
            segments?: PlaylistSegment[];
          };
          const segments = Array.isArray(data.segments) ? data.segments : [];
          if (segments.length > 0) {
            const toFetch =
              lastFetchedSeqRef.current === 0
                ? segments.slice(-2)
                : segments.filter((s) => s.seq > lastFetchedSeqRef.current);

            for (const seg of toFetch) {
              if (cancelled || firestoreDeliveredRef.current) break;
              lastFetchedSeqRef.current = Math.max(lastFetchedSeqRef.current, seg.seq);
              try {
                const segRes = await fetch(`/api/live/segment/${seg.seq}`, { cache: 'no-store' });
                if (!segRes.ok) continue;
                const blob = await segRes.blob();
                if (cancelled || blob.size === 0) continue;
                enqueueObjectUrl(seg.seq, URL.createObjectURL(blob));
              } catch {
                // skip transient segment error
              }
            }
          }
        }
      } catch {
        // transient network error while polling
      } finally {
        if (!cancelled && !firestoreDeliveredRef.current) {
          pollTimer = setTimeout(pollPlaylist, 1800);
        }
      }
    };

    pollTimer = setTimeout(pollPlaylist, 1500);

    return () => {
      cancelled = true;
      unsubSegments();
      if (pollTimer) clearTimeout(pollTimer);
      cleanupCameraBuffers();
    };
  }, [stream.mode, stream.isLive, stream.startedAt, stream.updatedAt, collapsed, cleanupCameraBuffers, playNextCameraSegment]);

  if (!stream.isLive) return null;

  return (
    <section
      id="live-broadcast-section"
      aria-label={title}
      className="bg-[#0B1B36] text-white rounded-md overflow-hidden border border-slate-800 shadow-lg"
    >
      {/* Broadcast Top Strip */}
      <div className="px-4 py-2.5 bg-gradient-to-r from-[#0B1B36] via-[#13294B] to-[#0B1B36] border-b border-slate-700/80 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#B91C1C] text-white text-[11px] font-bold uppercase tracking-wider rounded-sm shrink-0">
            <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
            <span>{lang === 'bn' ? 'সরাসরি সম্প্রচার' : 'LIVE NOW'}</span>
          </span>
          <h2 className="font-editorial text-sm sm:text-base font-bold text-white truncate">
            {title}
          </h2>
          {stream.presenterName && (
            <span className="hidden sm:inline-flex items-center gap-1 text-xs text-slate-300 shrink-0">
              <User className="w-3.5 h-3.5 text-amber-300" />
              <span>{stream.presenterName}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {stream.mode === 'stream_url' && isSafeUrl(normalizedStreamUrl) && (
            <a
              href={normalizedStreamUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="px-2.5 py-1 text-[11px] font-semibold bg-white/10 hover:bg-white/20 text-slate-100 rounded inline-flex items-center gap-1 transition-colors"
            >
              <ExternalLink className="w-3 h-3" />
              <span className="hidden sm:inline">{lang === 'bn' ? 'মূল লিংক' : 'Watch Link'}</span>
            </a>
          )}

          {stream.mode !== 'stream_url' || classified.kind !== 'embed' ? (
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              className="px-2.5 py-1 text-[11px] font-semibold bg-white/10 hover:bg-white/20 text-white rounded flex items-center gap-1 transition-colors"
            >
              {muted ? <VolumeX className="w-3.5 h-3.5 text-amber-300" /> : <Volume2 className="w-3.5 h-3.5 text-emerald-300" />}
              <span>{muted ? (lang === 'bn' ? 'সাউন্ড চালু করুন' : 'Unmute') : (lang === 'bn' ? 'মিউট' : 'Mute')}</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? 'Expand live broadcast' : 'Minimize live broadcast'}
            className="p-1.5 text-slate-300 hover:text-white hover:bg-white/10 rounded transition-colors"
          >
            {collapsed ? <Maximize2 className="w-4 h-4" /> : <Minimize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Video Player Viewport */}
      {!collapsed && (
        <div className="relative w-full aspect-video max-h-[540px] bg-black flex items-center justify-center">
          {stream.mode === 'camera' && (
            <>
              <video
                ref={cameraVideoRef}
                muted={muted}
                autoPlay
                playsInline
                onEnded={playNextCameraSegment}
                onError={playNextCameraSegment}
                className="w-full h-full object-contain bg-black"
              />
              {cameraWaiting && (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/85 text-slate-200 gap-2 p-4 text-center pointer-events-none">
                  <Radio className="w-8 h-8 text-[#B91C1C] animate-pulse" />
                  <p className="text-xs sm:text-sm font-medium">
                    {lang === 'bn'
                      ? 'স্টুডিও ক্যামেরা লাইভ ফিড সংযুক্ত হচ্ছে...'
                      : 'Connecting to live studio camera feed...'}
                  </p>
                </div>
              )}
            </>
          )}

          {stream.mode === 'library_video' && (
            <video
              ref={nativeVideoRef}
              src={directMedia.resolvedSrc}
              poster={isSafeUrl(stream.posterUrl) ? stream.posterUrl : undefined}
              controls
              autoPlay
              loop
              muted={muted}
              playsInline
              onError={() => void directMedia.handleMediaError()}
              className="w-full h-full object-contain bg-black"
            />
          )}

          {stream.mode === 'stream_url' && classified.kind === 'embed' && (
            <iframe
              key={classified.src}
              src={appendEmbedAutoplayParams(classified.src, true)}
              title={title}
              allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
              className="w-full h-full bg-black"
            />
          )}

          {stream.mode === 'stream_url' && classified.kind === 'hls' && (
            <video
              ref={hlsVideoRef}
              poster={isSafeUrl(stream.posterUrl) ? stream.posterUrl : undefined}
              controls
              autoPlay
              muted={muted}
              playsInline
              className="w-full h-full object-contain bg-black"
            />
          )}

          {stream.mode === 'stream_url' && classified.kind === 'native' && (
            <video
              ref={nativeVideoRef}
              src={directMedia.resolvedSrc || classified.src}
              poster={isSafeUrl(stream.posterUrl) ? stream.posterUrl : undefined}
              controls
              autoPlay
              muted={muted}
              playsInline
              onError={() => void directMedia.handleMediaError()}
              className="w-full h-full object-contain bg-black"
            />
          )}

          {stream.mode === 'stream_url' && classified.kind === 'none' && (
            <div className="p-6 text-center space-y-2 text-slate-300 text-xs">
              <Radio className="w-8 h-8 text-[#B91C1C] mx-auto" />
              <p>
                {lang === 'bn'
                  ? 'সরাসরি সম্প্রচার দেখতে নিচের বাটনে ক্লিক করুন।'
                  : 'Click below to open the live stream.'}
              </p>
              {isSafeUrl(normalizedStreamUrl) && (
                <a
                  href={normalizedStreamUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block px-4 py-2 bg-[#B91C1C] text-white font-semibold rounded"
                >
                  {lang === 'bn' ? 'লাইভ লিংক খুলুন' : 'Open Stream Link'}
                </a>
              )}
            </div>
          )}
        </div>
      )}

      {/* Live Ticker Footer Strip */}
      {stream.tickerText && (
        <div className="px-4 py-2 bg-[#B91C1C] text-white text-xs font-medium flex items-center gap-2">
          <span className="px-1.5 py-0.5 bg-white text-[#B91C1C] text-[10px] font-bold uppercase rounded-sm shrink-0">
            {lang === 'bn' ? 'সর্বশেষ' : 'LIVE'}
          </span>
          <p className="truncate">{stream.tickerText}</p>
        </div>
      )}
    </section>
  );
}
