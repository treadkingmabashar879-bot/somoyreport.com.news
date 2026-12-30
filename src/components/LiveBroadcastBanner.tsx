import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { collection, limit, onSnapshot, query } from 'firebase/firestore';
import Hls from 'hls.js';
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Maximize2,
  Minimize2,
  Radio,
  User,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { db } from '../lib/firebase';
import { useResolvedMediaSrc } from '../lib/mediaBlobResolver';
import { isSafeUrl } from '../lib/sanitize';
import { classifyVideoSource, isPortraitVideoUrl, normalizeStreamUrl } from '../lib/videoUtils';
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

interface VideoDimensions {
  width: number;
  height: number;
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
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: unknown }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'object' && val !== null && 'seconds' in val) {
    return Number((val as { seconds: number }).seconds || 0) * 1000;
  }
  return 0;
}

function buildEmbedIframeSrc(embedSrc: string, initialMuted: boolean): string {
  const sep = embedSrc.includes('?') ? '&' : '?';
  if (embedSrc.includes('youtube.com/embed/')) {
    const hasEnableJs = embedSrc.includes('enablejsapi=');
    const hasPlaysInline = embedSrc.includes('playsinline=');
    const extra = [
      'autoplay=1',
      `mute=${initialMuted ? '1' : '0'}`,
      hasPlaysInline ? '' : 'playsinline=1',
      hasEnableJs ? '' : 'enablejsapi=1',
      embedSrc.includes('rel=') ? '' : 'rel=0',
    ]
      .filter(Boolean)
      .join('&');
    return `${embedSrc}${sep}${extra}`;
  }
  if (embedSrc.includes('facebook.com/plugins/video.php')) {
    return `${embedSrc}${sep}autoplay=true&allowfullscreen=true${
      initialMuted ? '&mute=1&muted=true' : '&mute=0'
    }`;
  }
  return `${embedSrc}${sep}autoplay=1`;
}

export function LiveBroadcastBanner({ stream, lang }: LiveBroadcastBannerProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [muted, setMuted] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [videoDims, setVideoDims] = useState<VideoDimensions | null>(null);
  const [fbAudioNonce, setFbAudioNonce] = useState(0);

  const sectionRef = useRef<HTMLElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const nativeFsEnteredRef = useRef(false);
  const pendingYtUnmuteRef = useRef(false);

  const title =
    lang === 'bn'
      ? stream.titleBn || stream.titleEn || 'সরাসরি সম্প্রচার'
      : stream.titleEn || stream.titleBn || 'Live Broadcast';

  const normalizedStreamUrl = normalizeStreamUrl(stream.streamUrl);
  const classified = classifyVideoSource(normalizedStreamUrl);

  const isEmbed = stream.mode === 'stream_url' && classified.kind === 'embed';
  const isYouTubeEmbed = isEmbed && classified.src.includes('youtube.com/embed/');
  const isFacebookEmbed = isEmbed && classified.src.includes('facebook.com/plugins/video.php');

  // Resolved URL for library MP4/WebM/IndexedDB media or direct MP4 URL
  const directMedia = useResolvedMediaSrc(
    stream.mode === 'library_video' ||
      (stream.mode === 'stream_url' && classified.kind === 'native')
      ? classified.kind === 'native'
        ? classified.src
        : normalizedStreamUrl
      : null
  );

  // Reset tracked dimensions when source or broadcast mode changes
  useEffect(() => {
    setVideoDims(null);
    setMuted(true);
    setFbAudioNonce(0);
    pendingYtUnmuteRef.current = false;
  }, [stream.mode, normalizedStreamUrl, stream.isLive]);

  const handleVideoDimensions = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return;
    const vw = el.videoWidth;
    const vh = el.videoHeight;
    if (vw > 0 && vh > 0) {
      setVideoDims((prev) => {
        if (prev && prev.width === vw && prev.height === vh) return prev;
        return { width: vw, height: vh };
      });
    }
  }, []);

  const onVideoGeometryEvent = useCallback(
    (e: SyntheticEvent<HTMLVideoElement>) => {
      handleVideoDimensions(e.currentTarget);
    },
    [handleVideoDimensions]
  );

  const isPortraitVideo = videoDims
    ? videoDims.height > videoDims.width
    : isPortraitVideoUrl(normalizedStreamUrl);

  // Keep native fullscreen & screen orientation synced with stream orientation
  useEffect(() => {
    const onFullscreenChange = () => {
      const activeEl = document.fullscreenElement;
      if (activeEl && activeEl === sectionRef.current) {
        nativeFsEnteredRef.current = true;
        setIsFullscreen(true);
      } else if (!activeEl && nativeFsEnteredRef.current) {
        nativeFsEnteredRef.current = false;
        setIsFullscreen(false);
        try {
          (screen.orientation as { unlock?: () => void } | undefined)?.unlock?.();
        } catch {
          // ignore
        }
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, []);

  useEffect(() => {
    if (!isFullscreen) {
      document.body.style.overflow = '';
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    if (nativeFsEnteredRef.current && videoDims) {
      const targetOrientation = videoDims.width > videoDims.height ? 'landscape' : 'portrait';
      try {
        const orientationApi = screen.orientation as
          | { lock?: (orientation: string) => Promise<void> }
          | undefined;
        void orientationApi?.lock?.(targetOrientation)?.catch(() => {});
      } catch {
        // ignore unsupported browsers
      }
    }

    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isFullscreen, videoDims]);

  const enterFullscreen = useCallback(() => {
    setCollapsed(false);
    setIsFullscreen(true);

    const container = sectionRef.current;
    if (container && typeof container.requestFullscreen === 'function') {
      void container
        .requestFullscreen()
        .then(() => {
          nativeFsEnteredRef.current = true;
        })
        .catch(() => {
          // Fallback to fixed viewport theater overlay (already active via isFullscreen state)
          nativeFsEnteredRef.current = false;
        });
      return;
    }

    // iOS Safari native <video> fallback when element fullscreen isn't supported
    const activeVideo =
      cameraVideoRef.current || nativeVideoRef.current || hlsVideoRef.current;
    const webkitVideo = activeVideo as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (webkitVideo && typeof webkitVideo.webkitEnterFullscreen === 'function') {
      try {
        webkitVideo.webkitEnterFullscreen();
      } catch {
        // keep fixed theater overlay
      }
    }
  }, []);

  const exitFullscreen = useCallback(() => {
    setIsFullscreen(false);
    try {
      (screen.orientation as { unlock?: () => void } | undefined)?.unlock?.();
    } catch {
      // ignore
    }
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      nativeFsEnteredRef.current = false;
      void document.exitFullscreen().catch(() => {});
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      exitFullscreen();
    } else {
      enterFullscreen();
    }
  }, [isFullscreen, enterFullscreen, exitFullscreen]);

  // HLS video ref & lifecycle (kept separate from `muted` so toggling audio doesn't reload HLS)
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
        videoEl.muted = mutedRef.current;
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
      videoEl.muted = mutedRef.current;
      void videoEl.play().catch(() => {});
    }
    return undefined;
  }, [hlsSrc, collapsed]);

  useEffect(() => {
    if (hlsVideoRef.current) {
      hlsVideoRef.current.muted = muted;
    }
  }, [muted]);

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
    vid.muted = mutedRef.current;
    void vid.play().catch(() => {
      vid.muted = true;
      setMuted(true);
      void vid.play().catch(() => {});
    });
  }, []);

  useEffect(() => {
    if (cameraVideoRef.current) {
      cameraVideoRef.current.muted = muted;
    }
  }, [muted]);

  const sendYouTubeAudioCommand = useCallback((shouldMute: boolean) => {
    const targetWindow = iframeRef.current?.contentWindow;
    if (!targetWindow) {
      pendingYtUnmuteRef.current = !shouldMute;
      return;
    }
    const postCmd = (func: string, args: unknown[] = []) => {
      targetWindow.postMessage(
        JSON.stringify({ event: 'command', func, args }),
        '*'
      );
    };
    if (shouldMute) {
      pendingYtUnmuteRef.current = false;
      postCmd('mute');
    } else {
      pendingYtUnmuteRef.current = false;
      postCmd('unMute');
      postCmd('setVolume', [100]);
      postCmd('playVideo');
      setTimeout(() => {
        postCmd('unMute');
        postCmd('setVolume', [100]);
      }, 250);
    }
  }, []);

  const handleToggleAudio = useCallback(() => {
    const nextMuted = !muted;
    setMuted(nextMuted);

    if (isYouTubeEmbed) {
      sendYouTubeAudioCommand(nextMuted);
    } else if (isFacebookEmbed) {
      // Reload Facebook video plugin with mute=0 when user clicks Unmute
      setFbAudioNonce((n) => n + 1);
    }
  }, [muted, isYouTubeEmbed, isFacebookEmbed, sendYouTubeAudioCommand]);

  const streamStartMs = toTimestampMs(stream.startedAt) || toTimestampMs(stream.updatedAt);

  useEffect(() => {
    if (stream.mode !== 'camera' || !stream.isLive || collapsed) {
      cleanupCameraBuffers();
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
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

    const unsubSegments = onSnapshot(
      query(collection(db, 'live_streams', 'main', 'segments'), limit(8)),
      (snap) => {
        if (cancelled) return;
        const rows = snap.docs
          .map(
            (d) =>
              d.data() as {
                seq?: number;
                mimeType?: string;
                dataBase64?: string;
                updatedAt?: unknown;
              }
          )
          .filter(
            (row) =>
              typeof row.seq === 'number' &&
              typeof row.dataBase64 === 'string' &&
              row.dataBase64.length > 0
          )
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
                const segRes = await fetch(`/api/live/segment/${seg.seq}`, {
                  cache: 'no-store',
                });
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
  }, [stream.mode, stream.isLive, streamStartMs, collapsed, cleanupCameraBuffers, playNextCameraSegment]);

  if (!stream.isLive) return null;

  const embedBaseSrc = classified.kind === 'embed' ? classified.src : '';
  const embedIframeKey = isFacebookEmbed
    ? `${embedBaseSrc}-fb-${fbAudioNonce}`
    : embedBaseSrc;

  const embedIframeSrc = embedBaseSrc
    ? isFacebookEmbed
      ? buildEmbedIframeSrc(embedBaseSrc, fbAudioNonce === 0 ? true : muted)
      : buildEmbedIframeSrc(embedBaseSrc, true)
    : '';

  const playerViewportClass = isFullscreen
    ? 'relative flex-1 min-h-0 w-full bg-black flex items-center justify-center overflow-hidden'
    : isPortraitVideo
    ? 'relative w-full aspect-[9/16] max-h-[82dvh] sm:max-w-[440px] mx-auto bg-black flex items-center justify-center overflow-hidden'
    : 'relative w-full aspect-video max-h-[75dvh] sm:max-h-[600px] bg-black flex items-center justify-center overflow-hidden';

  return (
    <section
      ref={sectionRef}
      id="live-broadcast-section"
      aria-label={title}
      className={
        isFullscreen
          ? 'fixed inset-0 z-[120] bg-black text-white flex flex-col w-screen h-[100dvh]'
          : 'bg-[#0B1B36] text-white rounded-md overflow-hidden border border-slate-800 shadow-lg'
      }
    >
      {/* Broadcast Top Strip */}
      <div
        className={`px-3 sm:px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0 ${
          isFullscreen
            ? 'bg-black/90 border-white/15 backdrop-blur-sm'
            : 'bg-gradient-to-r from-[#0B1B36] via-[#13294B] to-[#0B1B36] border-slate-700/80'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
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

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {stream.mode === 'stream_url' && isSafeUrl(normalizedStreamUrl) && !isFullscreen && (
            <a
              href={normalizedStreamUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[40px] px-2.5 py-1.5 text-[11px] font-semibold bg-white/10 hover:bg-white/20 text-slate-100 rounded inline-flex items-center gap-1 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{lang === 'bn' ? 'মূল লিংক' : 'Watch Link'}</span>
            </a>
          )}

          <button
            type="button"
            onClick={handleToggleAudio}
            className="min-h-[40px] px-2.5 sm:px-3 py-1.5 text-[11px] font-semibold bg-white/15 hover:bg-white/25 text-white rounded flex items-center gap-1.5 transition-colors"
          >
            {muted ? (
              <VolumeX className="w-4 h-4 text-amber-300" />
            ) : (
              <Volume2 className="w-4 h-4 text-emerald-300" />
            )}
            <span>
              {muted
                ? lang === 'bn'
                  ? 'সাউন্ড চালু করুন'
                  : 'Unmute'
                : lang === 'bn'
                ? 'মিউট'
                : 'Mute'}
            </span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            className={`min-h-[40px] min-w-[40px] px-2.5 py-1.5 text-[11px] font-semibold rounded inline-flex items-center justify-center gap-1 transition-colors ${
              isFullscreen
                ? 'bg-red-700 hover:bg-red-600 text-white'
                : 'bg-white/15 hover:bg-white/25 text-white'
            }`}
          >
            {isFullscreen ? (
              <>
                <X className="w-4 h-4" />
                <span>{lang === 'bn' ? 'বের হন' : 'Exit'}</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-4 h-4" />
                <span className="hidden sm:inline">{lang === 'bn' ? 'ফুল স্ক্রিন' : 'Fullscreen'}</span>
              </>
            )}
          </button>

          {!isFullscreen && (
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              aria-label={collapsed ? 'Expand live broadcast' : 'Collapse live broadcast'}
              className="min-h-[40px] min-w-[40px] p-1.5 text-slate-300 hover:text-white hover:bg-white/10 rounded inline-flex items-center justify-center transition-colors"
            >
              {collapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
            </button>
          )}
        </div>
      </div>

      {/* Video Player Viewport */}
      {!collapsed && (
        <div className={isFullscreen ? 'flex-1 min-h-0 w-full bg-black flex flex-col' : 'w-full bg-black'}>
          <div className={playerViewportClass}>
            {stream.mode === 'camera' && (
              <>
                <video
                  ref={cameraVideoRef}
                  muted={muted}
                  autoPlay
                  playsInline
                  onLoadedMetadata={onVideoGeometryEvent}
                  onResize={onVideoGeometryEvent}
                  onPlaying={onVideoGeometryEvent}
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
                onLoadedMetadata={onVideoGeometryEvent}
                onResize={onVideoGeometryEvent}
                onPlaying={onVideoGeometryEvent}
                onError={() => void directMedia.handleMediaError()}
                className="w-full h-full object-contain bg-black"
              />
            )}

            {stream.mode === 'stream_url' && classified.kind === 'embed' && (
              <iframe
                ref={iframeRef}
                key={embedIframeKey}
                src={embedIframeSrc}
                title={title}
                onLoad={() => {
                  if (isYouTubeEmbed && (pendingYtUnmuteRef.current || !mutedRef.current)) {
                    sendYouTubeAudioCommand(false);
                  }
                }}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen; web-share; clipboard-write"
                allowFullScreen
                className="w-full h-full bg-black border-0"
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
                onLoadedMetadata={onVideoGeometryEvent}
                onResize={onVideoGeometryEvent}
                onPlaying={onVideoGeometryEvent}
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
                onLoadedMetadata={onVideoGeometryEvent}
                onResize={onVideoGeometryEvent}
                onPlaying={onVideoGeometryEvent}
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

            {/* Quick Corner Fullscreen Button for Camera / Non-native-control streams */}
            {stream.mode === 'camera' && !isFullscreen && (
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={lang === 'bn' ? 'ফুল স্ক্রিন' : 'Fullscreen'}
                className="absolute bottom-3 right-3 min-h-[44px] min-w-[44px] px-3 py-2 rounded-lg bg-black/75 hover:bg-black text-white border border-white/20 backdrop-blur-sm flex items-center gap-1.5 text-xs font-semibold shadow-lg transition-colors"
              >
                <Maximize2 className="w-4 h-4" />
                <span>{lang === 'bn' ? 'ফুল স্ক্রিন' : 'Fullscreen'}</span>
              </button>
            )}

            {isFullscreen && stream.mode === 'camera' && (
              <button
                type="button"
                onClick={exitFullscreen}
                aria-label={lang === 'bn' ? 'ফুল স্ক্রিন বন্ধ করুন' : 'Exit fullscreen'}
                className="absolute bottom-4 right-4 min-h-[44px] min-w-[44px] px-3 py-2 rounded-lg bg-black/70 hover:bg-black text-white border border-white/20 backdrop-blur-sm flex items-center gap-1.5 text-xs font-semibold shadow-lg transition-colors"
              >
                <Minimize2 className="w-4 h-4" />
                <span>{lang === 'bn' ? 'ছোট স্ক্রিন' : 'Exit'}</span>
              </button>
            )}
          </div>

          {isFacebookEmbed && !muted && (
            <div className="px-3 py-1.5 bg-slate-900/95 border-t border-white/10 text-[11px] text-slate-300 flex items-center justify-between gap-2">
              <span>
                {lang === 'bn'
                  ? 'সাউন্ড না শোনা গেলে ফেসবুক প্লেয়ারের ভেতরের স্পিকার আইকনে একবার ট্যাপ করুন।'
                  : 'If Facebook audio remains muted by browser policy, tap the speaker icon inside the player.'}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Live Ticker Footer Strip */}
      {stream.tickerText && (
        <div className="px-4 py-2 bg-[#B91C1C] text-white text-xs font-medium flex items-center gap-2 shrink-0">
          <span className="px-1.5 py-0.5 bg-white text-[#B91C1C] text-[10px] font-bold uppercase rounded-sm shrink-0">
            {lang === 'bn' ? 'সর্বশেষ' : 'LIVE'}
          </span>
          <p className="truncate">{stream.tickerText}</p>
        </div>
      )}
    </section>
  );
}
