import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  where,
} from 'firebase/firestore';
import Hls from 'hls.js';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Download,
  ExternalLink,
  Film,
  Mic,
  MicOff,
  Monitor,
  Radio,
  RefreshCw,
  Send,
  Square,
  Trash2,
  Video,
} from 'lucide-react';
import { usePortal } from '../../context/PortalContext';
import { triggerAutoDistribution } from '../../lib/autoDistribute';
import { auth, db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { useResolvedMediaSrc } from '../../lib/mediaBlobResolver';
import {
  extractVideoPosterFile,
  isSupportedVideoFile,
  uploadMediaFile,
} from '../../lib/mediaUpload';
import { clampText, isSafeUrl, toSlug } from '../../lib/sanitize';
import { computePublishedYear, extractSearchTokens } from '../../lib/searchIndex';
import { EDITORIAL_SLIDER_TAG } from '../../lib/slider';
import { classifyVideoSource, normalizeStreamUrl } from '../../lib/videoUtils';
import type {
  Author,
  Category,
  LiveBroadcastMode,
  LiveStreamConfig,
  MediaItem,
} from '../../types/news';

interface LiveStudioPanelProps {
  mediaItems: MediaItem[];
  categories?: Category[];
  authors?: Author[];
  onRefresh: () => Promise<void>;
  onNavigatePublic: (path: string) => void;
}

interface PostLiveRecording {
  file: File;
  previewUrl: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
}

const LIVE_SEGMENT_SLOTS = 6;
const MAX_FIRESTORE_SEGMENT_RAW_BYTES = 520 * 1024;
const MAX_UPLOAD_BYTES = 38 * 1024 * 1024;

function pickSupportedRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined') return 'video/webm';
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function isViewportPortrait(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerHeight >= window.innerWidth;
}

function getCameraConstraints(facing: 'user' | 'environment'): MediaTrackConstraints {
  const portrait = isViewportPortrait();
  return {
    facingMode: facing,
    width: { ideal: portrait ? 540 : 960 },
    height: { ideal: portrait ? 960 : 540 },
    frameRate: { ideal: 24, max: 30 },
  };
}

export function LiveStudioPanel({
  mediaItems,
  categories = [],
  authors = [],
  onRefresh,
  onNavigatePublic,
}: LiveStudioPanelProps) {
  const { user, portalUser, isAdmin, liveStream, refreshAuthProfile } = usePortal();

  const [mode, setMode] = useState<LiveBroadcastMode>('stream_url');
  const [titleBn, setTitleBn] = useState('সময় রিপোর্ট সরাসরি সম্প্রচার');
  const [titleEn, setTitleEn] = useState('SOMOY REPORT Live Broadcast');
  const [tickerText, setTickerText] = useState('');
  const [presenterName, setPresenterName] = useState('');
  const [streamUrl, setStreamUrl] = useState('');
  const [posterUrl, setPosterUrl] = useState('');
  const [isLive, setIsLive] = useState(false);

  const [saving, setSaving] = useState(false);
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Camera / Screen Live Studio state
  const [previewActive, setPreviewActive] = useState(false);
  const [previewIsPortrait, setPreviewIsPortrait] = useState(isViewportPortrait);
  const [captureSource, setCaptureSource] = useState<'camera' | 'screen'>('camera');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('environment');
  const [micMuted, setMicMuted] = useState(false);
  const [broadcastingCamera, setBroadcastingCamera] = useState(false);
  const [segmentsSent, setSegmentsSent] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);

  // Post-live recorded video publish state
  const [postLiveRecording, setPostLiveRecording] = useState<PostLiveRecording | null>(null);
  const [postHeadlineBn, setPostHeadlineBn] = useState('');
  const [postHeadlineEn, setPostHeadlineEn] = useState('');
  const [postSummaryBn, setPostSummaryBn] = useState('');
  const [postCategorySlug, setPostCategorySlug] = useState('bangladesh');
  const [postAddToSlider, setPostAddToSlider] = useState(true);
  const [postIsBreaking, setPostIsBreaking] = useState(false);
  const [publishingPostLive, setPublishingPostLive] = useState(false);
  const [publishedArticleSlug, setPublishedArticleSlug] = useState<string | null>(null);

  const hydratedFromLiveRef = useRef(false);
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const hlsPreviewRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const activeRecorderRef = useRef<MediaRecorder | null>(null);
  const fullRecorderRef = useRef<MediaRecorder | null>(null);
  const fullChunksRef = useRef<BlobPart[]>([]);
  const fullMimeRef = useRef<string>('video/webm');
  const fullStartedAtRef = useRef<number>(0);
  const segmentLoopActiveRef = useRef(false);
  const loopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const segmentSeqRef = useRef<number>(Math.floor(Date.now() / 1000));
  const consecutiveSegmentFailuresRef = useRef(0);

  const videoLibrary = mediaItems.filter((m) => m.type === 'video');

  useEffect(() => {
    return () => {
      if (postLiveRecording?.previewUrl) {
        URL.revokeObjectURL(postLiveRecording.previewUrl);
      }
    };
  }, [postLiveRecording]);

  useEffect(() => {
    let active = true;
    async function loadExisting() {
      if (liveStream) {
        setIsLive(Boolean(liveStream.isLive));
        if (!hydratedFromLiveRef.current) {
          hydratedFromLiveRef.current = true;
          setMode(liveStream.mode || 'stream_url');
          setTitleBn(liveStream.titleBn || 'সময় রিপোর্ট সরাসরি সম্প্রচার');
          setTitleEn(liveStream.titleEn || 'SOMOY REPORT Live Broadcast');
          setTickerText(liveStream.tickerText || '');
          setPresenterName(liveStream.presenterName || '');
          setStreamUrl(liveStream.mode === 'camera' ? '' : liveStream.streamUrl || '');
          setPosterUrl(liveStream.posterUrl || '');
        }
        return;
      }
      const snap = await getDoc(doc(db, 'live_streams', 'main')).catch(() => null);
      if (!active) return;
      if (!snap || !snap.exists()) {
        setIsLive(false);
        return;
      }
      const d = snap.data() as LiveStreamConfig;
      setIsLive(Boolean(d.isLive));
      if (!hydratedFromLiveRef.current) {
        hydratedFromLiveRef.current = true;
        setMode(d.mode || 'stream_url');
        setTitleBn(d.titleBn || 'সময় রিপোর্ট সরাসরি সম্প্রচার');
        setTitleEn(d.titleEn || 'SOMOY REPORT Live Broadcast');
        setTickerText(d.tickerText || '');
        setPresenterName(d.presenterName || '');
        setStreamUrl(d.mode === 'camera' ? '' : d.streamUrl || '');
        setPosterUrl(d.posterUrl || '');
      }
    }
    void loadExisting();
    return () => {
      active = false;
    };
  }, [liveStream]);

  useEffect(() => {
    if (!broadcastingCamera) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [broadcastingCamera]);

  // Sync mobile camera capture orientation cleanly whenever broadcaster rotates phone
  useEffect(() => {
    if (!previewActive && !broadcastingCamera) return;
    if (captureSource !== 'camera') return;

    const handleDeviceRotate = () => {
      const stream = mediaStreamRef.current;
      if (!stream) return;
      const track = stream.getVideoTracks()[0];
      if (!track || typeof track.applyConstraints !== 'function') return;
      const portrait = isViewportPortrait();
      setPreviewIsPortrait(portrait);
      void track
        .applyConstraints({
          width: { ideal: portrait ? 540 : 960 },
          height: { ideal: portrait ? 960 : 540 },
        })
        .catch(() => {});
    };

    window.addEventListener('orientationchange', handleDeviceRotate);
    window.addEventListener('resize', handleDeviceRotate);
    const screenOrientation = screen.orientation as
      | { addEventListener?: (t: string, cb: () => void) => void; removeEventListener?: (t: string, cb: () => void) => void }
      | undefined;
    screenOrientation?.addEventListener?.('change', handleDeviceRotate);

    return () => {
      window.removeEventListener('orientationchange', handleDeviceRotate);
      window.removeEventListener('resize', handleDeviceRotate);
      screenOrientation?.removeEventListener?.('change', handleDeviceRotate);
    };
  }, [previewActive, broadcastingCamera, captureSource]);

  const stopFullRecorderAndFinalize = useCallback(async (): Promise<PostLiveRecording | null> => {
    const rec = fullRecorderRef.current;
    const startedAt = fullStartedAtRef.current;
    fullRecorderRef.current = null;
    fullStartedAtRef.current = 0;

    if (!rec) {
      fullChunksRef.current = [];
      return null;
    }

    if (rec.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const prevOnStop = rec.onstop;
        rec.onstop = (ev) => {
          if (typeof prevOnStop === 'function') {
            try {
              prevOnStop.call(rec, ev);
            } catch {
              // ignore
            }
          }
          done();
        };
        setTimeout(done, 2500);
        try {
          rec.stop();
        } catch {
          done();
        }
      });
    }

    const chunks = fullChunksRef.current;
    fullChunksRef.current = [];
    if (chunks.length === 0) return null;

    const mimeType = (rec.mimeType || fullMimeRef.current || 'video/webm').split(';')[0] || 'video/webm';
    const blob = new Blob(chunks, { type: mimeType });
    if (blob.size < 1024) return null;

    const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
    const file = new File([blob], `live-broadcast-${Date.now()}.${ext}`, {
      type: mimeType,
    });
    const previewUrl = URL.createObjectURL(blob);
    const durationSec = startedAt > 0 ? Math.max(1, Math.round((Date.now() - startedAt) / 1000)) : 1;

    return {
      file,
      previewUrl,
      mimeType,
      sizeBytes: blob.size,
      durationSec,
    };
  }, []);

  const stopCameraTracks = useCallback(() => {
    segmentLoopActiveRef.current = false;
    consecutiveSegmentFailuresRef.current = 0;
    if (loopTimerRef.current) {
      clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    if (activeRecorderRef.current && activeRecorderRef.current.state !== 'inactive') {
      try {
        activeRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    activeRecorderRef.current = null;
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (videoPreviewRef.current) {
      videoPreviewRef.current.srcObject = null;
    }
    setPreviewActive(false);
    setBroadcastingCamera(false);
  }, []);

  useEffect(() => {
    return () => {
      if (fullRecorderRef.current && fullRecorderRef.current.state !== 'inactive') {
        try {
          fullRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      stopCameraTracks();
    };
  }, [stopCameraTracks]);

  const normalizedStreamUrl = normalizeStreamUrl(streamUrl);
  const classifiedPreview = classifyVideoSource(normalizedStreamUrl);

  const previewResolvedMedia = useResolvedMediaSrc(
    classifiedPreview.kind === 'native' || mode === 'library_video'
      ? classifiedPreview.kind === 'native'
        ? classifiedPreview.src
        : normalizedStreamUrl
      : null
  );

  const hlsPreviewSrc =
    mode === 'stream_url' && classifiedPreview.kind === 'hls' ? classifiedPreview.src : '';

  // HLS preview player in studio
  useEffect(() => {
    if (!hlsPreviewSrc || !hlsPreviewRef.current) {
      return;
    }
    const videoEl = hlsPreviewRef.current;

    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true, lowLatencyMode: true });
      hls.loadSource(hlsPreviewSrc);
      hls.attachMedia(videoEl);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        void videoEl.play().catch(() => {});
      });
      return () => {
        hls.destroy();
      };
    } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = hlsPreviewSrc;
    }
    return undefined;
  }, [hlsPreviewSrc]);

  const persistLiveState = useCallback(
    async (nextIsLive: boolean, overrideMode?: LiveBroadcastMode, overrideUrl?: string) => {
      if (!user || !isAdmin) return false;
      const effectiveMode = overrideMode || mode;
      const rawUrl = overrideUrl !== undefined ? overrideUrl : streamUrl;
      const effectiveUrl =
        effectiveMode === 'camera'
          ? '/api/live/playlist'
          : normalizeStreamUrl(rawUrl).slice(0, 1000);

      if (nextIsLive && effectiveMode !== 'camera') {
        if (!effectiveUrl) {
          setStatusMsg(null);
          setErrorMsg('লাইভ শুরু করার আগে অনুগ্রহ করে ভিডিও বা স্ট্রিম লিংক দিন।');
          return false;
        }
        if (!effectiveUrl.startsWith('firestore:') && !isSafeUrl(effectiveUrl)) {
          setStatusMsg(null);
          setErrorMsg('সঠিক https:// অথবা আপলোড করা ভিডিও লিংক দিন।');
          return false;
        }
        if (effectiveUrl !== streamUrl) {
          setStreamUrl(effectiveUrl);
        }
      }

      setSaving(true);
      setErrorMsg(null);
      setStatusMsg(null);
      try {
        const actorUid = auth.currentUser?.uid || user.uid;
        const writeLiveDoc = () =>
          setDoc(doc(db, 'live_streams', 'main'), {
            titleBn: (titleBn.trim() || 'সময় রিপোর্ট সরাসরি সম্প্রচার').slice(0, 200),
            titleEn: (titleEn.trim() || 'SOMOY REPORT Live Broadcast').slice(0, 200),
            tickerText: tickerText.trim().slice(0, 400),
            presenterName: presenterName.trim().slice(0, 120),
            mode: effectiveMode,
            streamUrl: effectiveUrl,
            posterUrl: normalizeStreamUrl(posterUrl).slice(0, 1000),
            isLive: nextIsLive,
            startedAt: serverTimestamp(),
            updatedBy: actorUid,
            updatedAt: serverTimestamp(),
          });

        try {
          await writeLiveDoc();
        } catch (firstErr) {
          const msg = firstErr instanceof Error ? firstErr.message.toLowerCase() : '';
          if ((msg.includes('permission') || msg.includes('insufficient')) && auth.currentUser) {
            await auth.currentUser.getIdToken(true).catch(() => {});
            await refreshAuthProfile().catch(() => {});
            await writeLiveDoc();
          } else {
            throw firstErr;
          }
        }
        setIsLive(nextIsLive);
        setStatusMsg(
          nextIsLive
            ? 'লাইভ ভিডিও এখন মূল পেইজে সরাসরি প্রচার হচ্ছে!'
            : 'লাইভ সম্প্রচার বন্ধ করা হয়েছে।'
        );
        return true;
      } catch (err) {
        setIsLive(Boolean(liveStream?.isLive));
        try {
          handleFirestoreError(err, OperationType.WRITE, 'live_streams/main');
        } catch (formattedErr) {
          setErrorMsg(formattedErr instanceof Error ? formattedErr.message : 'লাইভ সেভ করতে ব্যর্থ।');
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [
      user,
      isAdmin,
      mode,
      streamUrl,
      titleBn,
      titleEn,
      tickerText,
      presenterName,
      posterUrl,
      liveStream?.isLive,
      refreshAuthProfile,
    ]
  );

  const startFullSessionRecorder = useCallback((stream: MediaStream, mimeType: string) => {
    fullChunksRef.current = [];
    fullMimeRef.current = mimeType || 'video/webm';
    fullStartedAtRef.current = Date.now();
    try {
      const options: MediaRecorderOptions = mimeType
        ? { mimeType, videoBitsPerSecond: 420_000, audioBitsPerSecond: 48_000 }
        : { videoBitsPerSecond: 420_000, audioBitsPerSecond: 48_000 };
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, options);
      } catch {
        recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      }
      fullRecorderRef.current = recorder;
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          fullChunksRef.current.push(ev.data);
        }
      };
      recorder.start(1000);
    } catch {
      fullRecorderRef.current = null;
    }
  }, []);

  const uploadLiveSegment = useCallback(async (blob: Blob, mimeType: string) => {
    const currentUser = auth.currentUser;
    if (!currentUser || blob.size < 256) return;

    const cleanMime = (mimeType.split(';')[0] || 'video/webm').slice(0, 100);
    segmentSeqRef.current += 1;
    const seq = segmentSeqRef.current;
    const slot = seq % LIVE_SEGMENT_SLOTS;

    let anyOk = false;
    let lastErrText = '';

    if (blob.size <= MAX_FIRESTORE_SEGMENT_RAW_BYTES) {
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const dataBase64 = uint8ToBase64(bytes);
        if (dataBase64.length > 0 && dataBase64.length <= 750000) {
          await setDoc(doc(db, 'live_streams', 'main', 'segments', `slot_${slot}`), {
            seq,
            slot,
            mimeType: cleanMime,
            dataBase64,
            uploadedBy: currentUser.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          anyOk = true;
        }
      } catch (err) {
        lastErrText = err instanceof Error ? err.message : String(err);
      }
    } else {
      lastErrText = `Chunk (${Math.round(blob.size / 1024)}KB) exceeded 520KB relay limit.`;
    }

    try {
      const token = await currentUser.getIdToken();
      const resp = await fetch('/api/live/ingest', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'x-mime-type': cleanMime,
        },
        body: blob,
      });
      if (resp.ok) {
        anyOk = true;
      } else if (!anyOk) {
        const body = await resp.json().catch(() => ({}));
        lastErrText = (body as { error?: string }).error || lastErrText || `HTTP ${resp.status}`;
      }
    } catch {
      // keep streaming cleanly via Firestore relay
    }

    if (anyOk) {
      consecutiveSegmentFailuresRef.current = 0;
      setSegmentsSent((c) => c + 1);
    } else {
      consecutiveSegmentFailuresRef.current += 1;
      if (consecutiveSegmentFailuresRef.current >= 2 && lastErrText) {
        setErrorMsg(`ক্যামেরা লাইভ সেগমেন্ট পাঠাতে সমস্যা হচ্ছে: ${lastErrText}`);
      }
    }
  }, []);

  const runSegmentLoop = useCallback(
    (stream: MediaStream, mimeType: string) => {
      if (!segmentLoopActiveRef.current) return;

      try {
        const baseOptions: MediaRecorderOptions = mimeType
          ? { mimeType, videoBitsPerSecond: 320_000, audioBitsPerSecond: 48_000 }
          : { videoBitsPerSecond: 320_000, audioBitsPerSecond: 48_000 };

        let recorder: MediaRecorder;
        try {
          recorder = new MediaRecorder(stream, baseOptions);
        } catch {
          recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        }

        activeRecorderRef.current = recorder;
        const parts: BlobPart[] = [];

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            parts.push(ev.data);
          }
        };

        recorder.onstop = () => {
          const finalType = recorder.mimeType || mimeType || 'video/webm';
          const fullBlob = new Blob(parts, { type: finalType });
          void uploadLiveSegment(fullBlob, finalType);
          if (segmentLoopActiveRef.current && mediaStreamRef.current) {
            runSegmentLoop(mediaStreamRef.current, mimeType);
          }
        };

        recorder.start();
        loopTimerRef.current = setTimeout(() => {
          if (recorder.state === 'recording') {
            recorder.stop();
          }
        }, 2400);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'MediaRecorder error');
        segmentLoopActiveRef.current = false;
        setBroadcastingCamera(false);
      }
    },
    [uploadLiveSegment]
  );

  const preparePostLiveDraft = useCallback(
    (recording: PostLiveRecording) => {
      setPublishedArticleSlug(null);
      setPostLiveRecording((prev) => {
        if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
        return recording;
      });
      setPostHeadlineBn(titleBn.trim() || 'সময় রিপোর্ট সরাসরি সম্প্রচার');
      setPostHeadlineEn(titleEn.trim() || 'SOMOY REPORT Live Broadcast');
      setPostSummaryBn(
        tickerText.trim() ||
          `${titleBn.trim() || 'সরাসরি সম্প্রচার'} — সম্পূর্ণ লাইভ ভিডিও প্রতিবেদন।`
      );
      const preferredCat =
        categories.find((c) => c.slug === 'video')?.slug ||
        categories.find((c) => c.slug === 'bangladesh')?.slug ||
        categories[0]?.slug ||
        'bangladesh';
      setPostCategorySlug(preferredCat);
      setPostAddToSlider(true);
      setPostIsBreaking(false);
    },
    [titleBn, titleEn, tickerText, categories]
  );

  const startCapturePreview = async (
    source: 'camera' | 'screen',
    nextFacing: 'user' | 'environment' = facingMode
  ): Promise<MediaStream | null> => {
    setErrorMsg(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
      setErrorMsg('এই ব্রাউজার বা অসুরক্ষিত সংযোগে ক্যামেরা/স্ক্রিন শেয়ার সমর্থিত নয় (HTTPS প্রয়োজন)।');
      return null;
    }

    const wasBroadcasting = segmentLoopActiveRef.current;

    if (activeRecorderRef.current && activeRecorderRef.current.state !== 'inactive') {
      try {
        activeRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    if (fullRecorderRef.current && fullRecorderRef.current.state !== 'inactive') {
      // Preserve prior clip before replacing stream
      const priorClip = await stopFullRecorderAndFinalize();
      if (priorClip) {
        preparePostLiveDraft(priorClip);
      }
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }

    try {
      let stream: MediaStream;
      if (source === 'screen') {
        const display = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: true,
        });
        try {
          const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
          mic.getAudioTracks().forEach((t) => display.addTrack(t));
        } catch {
          // proceed with system audio or silent screen share
        }
        stream = display;
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          video: getCameraConstraints(nextFacing),
          audio: true,
        });
      }

      stream.getAudioTracks().forEach((t) => {
        t.enabled = !micMuted;
      });
      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          void (async () => {
            const clip = await stopFullRecorderAndFinalize();
            if (clip) {
              preparePostLiveDraft(clip);
            }
            stopCameraTracks();
          })();
        };
      });
      mediaStreamRef.current = stream;
      setCaptureSource(source);
      setPreviewActive(true);
      setPreviewIsPortrait(source === 'camera' && isViewportPortrait());

      if (videoPreviewRef.current) {
        videoPreviewRef.current.srcObject = stream;
        void videoPreviewRef.current.play().catch(() => {});
      }

      if (wasBroadcasting) {
        const mimeType = pickSupportedRecorderMime();
        startFullSessionRecorder(stream, mimeType);
        runSegmentLoop(stream, mimeType);
      }

      return stream;
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? `ক্যামেরা/মাইক্রোফোন চালু করা যায়নি: ${err.message}`
          : 'ক্যামেরা বা স্ক্রিন শেয়ার করার অনুমতি পাওয়া যায়নি।'
      );
      return null;
    }
  };

  const toggleMicMute = () => {
    const nextMuted = !micMuted;
    setMicMuted(nextMuted);
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getAudioTracks().forEach((t) => {
        t.enabled = !nextMuted;
      });
    }
  };

  const handleGoLiveWithCamera = async () => {
    if (!isAdmin) return;
    if (typeof MediaRecorder === 'undefined') {
      setErrorMsg('এই ব্রাউজারে সরাসরি ক্যামেরা রেকর্ডিং সমর্থিত নয়।');
      return;
    }

    let stream = mediaStreamRef.current;
    if (!stream) {
      stream = await startCapturePreview(captureSource, facingMode);
    }
    if (!stream) return;

    const saved = await persistLiveState(true, 'camera', '/api/live/playlist');
    if (!saved) {
      return;
    }

    setPostLiveRecording((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
    setPublishedArticleSlug(null);

    const mimeType = pickSupportedRecorderMime();
    segmentSeqRef.current = Math.floor(Date.now() / 1000);
    consecutiveSegmentFailuresRef.current = 0;
    setSegmentsSent(0);
    segmentLoopActiveRef.current = true;
    setBroadcastingCamera(true);
    startFullSessionRecorder(stream, mimeType);
    runSegmentLoop(stream, mimeType);
  };

  const handleStopAllLive = async () => {
    const wasCameraMode = mode === 'camera' || broadcastingCamera || Boolean(fullRecorderRef.current);
    const recordedClip = wasCameraMode ? await stopFullRecorderAndFinalize() : null;
    stopCameraTracks();
    const ok = await persistLiveState(false);

    if (recordedClip) {
      preparePostLiveDraft(recordedClip);
      setStatusMsg('ক্যামেরা লাইভ শেষ হয়েছে! নিচে ভিডিওটি দেখে এক ক্লিকেই পোর্টালে পোস্ট করতে পারেন।');
    }

    void Promise.allSettled(
      Array.from({ length: LIVE_SEGMENT_SLOTS }, (_, slot) =>
        deleteDoc(doc(db, 'live_streams', 'main', 'segments', `slot_${slot}`))
      )
    );

    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        await fetch('/api/live/reset', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
      }
    } catch {
      // ignore
    }
    return ok;
  };

  const handlePublishRecordedLive = async () => {
    if (!user || !isAdmin || !postLiveRecording) return;
    const bnText = postHeadlineBn.trim();
    const enText = postHeadlineEn.trim();
    if (!bnText && !enText) {
      setErrorMsg('পোস্ট করার আগে বাংলা বা ইংরেজি শিরোনাম লিখুন।');
      return;
    }
    if (postLiveRecording.sizeBytes > MAX_UPLOAD_BYTES) {
      setErrorMsg(
        'রেকর্ডকৃত ভিডিও ফাইল ৩৮ এমবি-র বেশি হয়েছে। "ডাউনলোড করুন" বাটন দিয়ে ফোনে সেভ করে নিন অথবা YouTube/Facebook-এ আপলোড করে লিংক যুক্ত করুন।'
      );
      return;
    }

    setPublishingPostLive(true);
    setErrorMsg(null);
    setStatusMsg(null);

    try {
      const actorUid = auth.currentUser?.uid || user.uid;

      // Extract poster frame & upload both video + poster in parallel
      const posterFile = await extractVideoPosterFile(postLiveRecording.file).catch(() => null);
      const [uploadedVideo, uploadedPoster] = await Promise.all([
        uploadMediaFile(postLiveRecording.file),
        posterFile ? uploadMediaFile(posterFile).catch(() => null) : Promise.resolve(null),
      ]);

      // Register uploaded video in media catalog
      try {
        await setDoc(doc(db, 'media', `med_${Date.now()}`), {
          url: uploadedVideo.url,
          storagePath: uploadedVideo.storagePath,
          type: 'video',
          fileName: clampText(postLiveRecording.file.name, 200),
          mimeType: uploadedVideo.mimeType,
          sizeBytes: uploadedVideo.sizeBytes,
          altText: clampText(enText || bnText || 'Recorded Live Broadcast', 300),
          caption: clampText(postSummaryBn || bnText || 'Live Broadcast Archive', 400),
          copyrightCredit: 'SOMOY REPORT',
          uploadedBy: actorUid,
          createdAt: serverTimestamp(),
        });
      } catch {
        // non-fatal media catalog failure
      }

      const baseSlug = toSlug(enText || bnText || `live-${Date.now().toString(36)}`);
      let finalSlug = baseSlug;
      const dupSnap = await getDocs(
        query(collection(db, 'articles'), where('slug', '==', finalSlug), limit(1))
      ).catch(() => null);
      if (dupSnap && !dupSnap.empty) {
        finalSlug = `${baseSlug.slice(0, 140)}-${Date.now().toString(36).slice(-5)}`;
      }

      const selectedAuthor = authors[0];
      const authorName = clampText(
        selectedAuthor?.nameEn ||
          selectedAuthor?.nameBn ||
          portalUser?.displayName ||
          user.displayName ||
          'Editorial Desk',
        120
      );
      const rawAuthorId = selectedAuthor?.id || 'staff-author';
      const safeAuthorId = /^[a-zA-Z0-9_-]{1,128}$/.test(rawAuthorId) ? rawAuthorId : 'staff-author';
      const safeCategorySlug = toSlug(postCategorySlug || 'bangladesh') || 'bangladesh';
      const summaryText = postSummaryBn.trim() || bnText || enText;
      const finalFeaturedImage = clampText(
        uploadedPoster?.url || normalizeStreamUrl(posterUrl) || '',
        1000
      );
      const finalTags = postAddToSlider ? [EDITORIAL_SLIDER_TAG] : [];
      const publishedYear = computePublishedYear({});
      const searchTokens = extractSearchTokens({
        slug: finalSlug,
        headlineBn: clampText(bnText, 300),
        headlineEn: clampText(enText, 300),
        summaryBn: clampText(summaryText, 1000),
        summaryEn: clampText(enText || summaryText, 1000),
        categorySlug: safeCategorySlug,
        tags: finalTags,
        authorName,
        publishedYear,
      });

      const articleId = `art_${Date.now().toString(36)}`;
      const writeArticle = () =>
        setDoc(doc(db, 'articles', articleId), {
          slug: finalSlug,
          headlineBn: clampText(bnText, 300),
          headlineEn: clampText(enText, 300),
          subheadlineBn: '',
          subheadlineEn: '',
          summaryBn: clampText(summaryText, 1000),
          summaryEn: clampText(enText || summaryText, 1000),
          contentBn: bnText
            ? `<p>${bnText}</p>${postSummaryBn.trim() ? `<p>${postSummaryBn.trim()}</p>` : ''}`
            : '',
          contentEn: enText ? `<p>${enText}</p>` : '',
          featuredImage: finalFeaturedImage,
          imageCaption: clampText(bnText || enText, 400),
          imageCredit: 'SOMOY REPORT Live Studio',
          categorySlug: safeCategorySlug,
          subcategorySlug: '',
          tags: finalTags,
          authorId: safeAuthorId,
          authorName,
          authorAvatar: clampText(selectedAuthor?.avatarUrl || '', 500),
          sourceAttribution: clampText(presenterName.trim() || 'SOMOY REPORT Live Desk', 200),
          language: bnText && enText ? 'both' : bnText ? 'bn' : 'en',
          seoTitle: clampText(enText || bnText, 180),
          seoDescription: clampText(summaryText, 400),
          seoKeywords: '',
          isFeatured: postAddToSlider,
          isBreaking: postIsBreaking,
          commentsEnabled: true,
          homepagePlacement: postAddToSlider ? 'hero' : 'section',
          status: 'published',
          workflowStage: 'published',
          readingTime: 1,
          viewsCount: 0,
          correctionNotice: '',
          formatType: 'video',
          videoUrl: clampText(uploadedVideo.url, 1000),
          galleryImages: [],
          publishedYear,
          searchTokens,
          createdBy: actorUid,
          publishedAt: serverTimestamp(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

      try {
        await writeArticle();
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message.toLowerCase() : '';
        if ((msg.includes('permission') || msg.includes('insufficient')) && auth.currentUser) {
          await auth.currentUser.getIdToken(true).catch(() => {});
          await refreshAuthProfile().catch(() => {});
          await writeArticle();
        } else {
          throw firstErr;
        }
      }

      void triggerAutoDistribution({
        id: articleId,
        slug: finalSlug,
        headlineBn: bnText,
        headlineEn: enText,
        summaryBn: summaryText,
        summaryEn: enText || summaryText,
        contentBn: bnText ? `<p>${bnText}</p><p>${summaryText}</p>` : '',
        contentEn: enText ? `<p>${enText}</p>` : '',
        featuredImage: finalFeaturedImage,
        categorySlug: safeCategorySlug,
        authorName,
        tags: postAddToSlider ? ['live-broadcast', EDITORIAL_SLIDER_TAG] : ['live-broadcast'],
        publishedAtMs: Date.now(),
      });

      setPublishedArticleSlug(finalSlug);
      setPostLiveRecording((prev) => {
        if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
        return null;
      });
      setStatusMsg(
        postAddToSlider
          ? 'লাইভ ভিডিওটি নিউজ ও ৪:৩ টপ স্লাইডারে সফলভাবে পাবলিশ হয়েছে!'
          : 'লাইভ ভিডিওটি নিউজ পোর্টালে সফলভাবে পাবলিশ হয়েছে!'
      );
      await onRefresh();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'articles');
      } catch (formattedErr) {
        setErrorMsg(
          formattedErr instanceof Error ? formattedErr.message : 'লাইভ ভিডিও পাবলিশ করতে ব্যর্থ হয়েছে।'
        );
      }
    } finally {
      setPublishingPostLive(false);
    }
  };

  const handleUploadLiveVideoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user) return;
    if (!isSupportedVideoFile(file)) {
      setErrorMsg('দয়া করে সঠিক ভিডিও ফাইল (MP4, WebM, MOV) বেছে নিন।');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setErrorMsg(
        'ভিডিও ফাইল ৩৮ এমবি-র কম হতে হবে। বড় লাইভ ভিডিওর জন্য YouTube Live বা Facebook Live লিংক ব্যবহার করুন।'
      );
      e.target.value = '';
      return;
    }
    setUploadingVideo(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const uploaded = await uploadMediaFile(file);
      setStreamUrl(uploaded.url);
      try {
        await setDoc(doc(db, 'media', `med_${Date.now()}`), {
          url: uploaded.url,
          storagePath: uploaded.storagePath,
          type: 'video',
          fileName: (file.name || 'live-video.mp4').slice(0, 200),
          mimeType: uploaded.mimeType,
          sizeBytes: uploaded.sizeBytes,
          altText: (titleEn || titleBn || file.name || 'Live video').slice(0, 280),
          caption: 'Live Broadcast Video',
          copyrightCredit: 'SOMOY REPORT',
          uploadedBy: user.uid,
          createdAt: serverTimestamp(),
        });
      } catch {
        // non-fatal media catalog error
      }
      setStatusMsg('ভিডিও আপলোড সম্পন্ন হয়েছে! এখন "এই ভিডিওটি লাইভ হিসেবে পেইজে প্রচার করুন" চাপুন।');
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ভিডিও আপলোড ব্যর্থ হয়েছে।');
    } finally {
      e.target.value = '';
      setUploadingVideo(false);
    }
  };

  const formattedClock = `${String(Math.floor(elapsedSec / 60)).padStart(2, '0')}:${String(
    elapsedSec % 60
  ).padStart(2, '0')}`;

  if (!isAdmin) {
    return (
      <div className="bg-white border border-amber-200 rounded-lg p-6 text-xs text-slate-700 space-y-2">
        <div className="font-bold text-[#0B1B36]">
          সরাসরি লাইভ প্রচার পরিচালনা করার অনুমতি শুধু Editor, News Manager ও Super Admin-এর রয়েছে।
        </div>
        <p>
          আপনার বর্তমান রোল: <strong>{portalUser?.role || 'unknown'}</strong> · UID:{' '}
          <code className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">{user?.uid}</code>
        </p>
        <p className="text-slate-500">
          Super Admin-কে Admin Users প্যানেল থেকে আপনার রোল <strong>Editor</strong> বা{' '}
          <strong>Super Admin</strong> করে দিতে বলুন, তারপর নিচের বাটনে চাপুন।
        </p>
        <button
          type="button"
          onClick={() => void refreshAuthProfile()}
          className="px-3.5 py-1.5 bg-[#0B1B36] text-white font-semibold rounded"
        >
          পারমিশন রিফ্রেশ করুন
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Live Status Banner */}
      <div
        className={`border rounded-lg p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
          isLive
            ? 'bg-red-950 text-white border-red-800'
            : 'bg-white text-[#0B1B36] border-slate-200'
        }`}
      >
        <div className="flex items-start gap-3">
          <div
            className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
              isLive ? 'bg-[#B91C1C] text-white animate-pulse' : 'bg-slate-100 text-slate-600'
            }`}
          >
            <Radio className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold">
                {isLive ? 'LIVE ON AIR — সরাসরি সম্প্রচার চলছে' : 'Live Broadcast Studio (সরাসরি লাইভ)'}
              </h2>
              {isLive && (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-red-600 text-white rounded-sm">
                  LIVE
                </span>
              )}
            </div>
            <p className={`text-xs mt-1 ${isLive ? 'text-red-100' : 'text-slate-500'}`}>
              এখান থেকে যেকোনো লাইভ ভিডিও, ক্যামেরা সম্প্রচার বা আপলোড করা ভিডিও চালু করলে সাথে সাথে মূল পোর্টাল পেইজে প্রচার হবে।
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigatePublic('/')}
            className={`min-h-[42px] px-3 py-2 text-xs font-semibold rounded inline-flex items-center gap-1.5 border ${
              isLive
                ? 'border-white/30 text-white hover:bg-white/10'
                : 'border-slate-300 text-[#0B1B36] hover:bg-slate-50'
            }`}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>পাবলিক পেইজ দেখুন</span>
          </button>

          {isLive && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleStopAllLive()}
              className="min-h-[42px] px-4 py-2 text-xs font-bold bg-white text-red-900 rounded hover:bg-red-50 inline-flex items-center gap-1.5"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>লাইভ বন্ধ করুন</span>
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{statusMsg}</span>
          </div>
          {publishedArticleSlug && (
            <button
              type="button"
              onClick={() => onNavigatePublic(`/article/${publishedArticleSlug}`)}
              className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white font-semibold rounded inline-flex items-center gap-1.5"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>পাবলিশ হওয়া নিউজ দেখুন</span>
            </button>
          )}
        </div>
      )}
      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-800 break-words whitespace-pre-wrap overflow-hidden">
          {errorMsg}
        </div>
      )}

      {/* Post-Live Recording Publish Card */}
      {postLiveRecording && (
        <div className="bg-white border-2 border-[#B91C1C]/40 rounded-lg p-5 space-y-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-[#0B1B36]">
                লাইভ ভিডিওটি পোর্টালে পোস্ট করুন (Post Recorded Live Broadcast)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                স্থিতিকাল: {Math.floor(postLiveRecording.durationSec / 60)}:
                {String(postLiveRecording.durationSec % 60).padStart(2, '0')} · ফাইল সাইজ:{' '}
                {(postLiveRecording.sizeBytes / (1024 * 1024)).toFixed(2)} MB
              </p>
            </div>
            <div className="flex items-center gap-2">
              <a
                href={postLiveRecording.previewUrl}
                download={postLiveRecording.file.name}
                className="min-h-[40px] px-3 py-1.5 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>ডাউনলোড করুন</span>
              </a>
              <button
                type="button"
                disabled={publishingPostLive}
                onClick={() => {
                  setPostLiveRecording((prev) => {
                    if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
                    return null;
                  });
                }}
                className="min-h-[40px] px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 rounded inline-flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>বাদ দিন</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            <div className="lg:col-span-5 bg-black rounded overflow-hidden border border-slate-800">
              <video
                src={postLiveRecording.previewUrl}
                controls
                playsInline
                className="w-full max-h-[340px] object-contain bg-black"
              />
            </div>

            <div className="lg:col-span-7 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  সংবাদ / ভিডিও শিরোনাম (বাংলা) *
                </label>
                <input
                  type="text"
                  value={postHeadlineBn}
                  onChange={(e) => setPostHeadlineBn(e.target.value)}
                  placeholder="লাইভ সংবাদের শিরোনাম লিখুন"
                  className="w-full px-3 py-2 border border-slate-300 rounded"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Title (English)
                  </label>
                  <input
                    type="text"
                    value={postHeadlineEn}
                    onChange={(e) => setPostHeadlineEn(e.target.value)}
                    placeholder="Live News Headline (English)"
                    className="w-full px-3 py-2 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    বিভাগ (Category)
                  </label>
                  <select
                    value={postCategorySlug}
                    onChange={(e) => setPostCategorySlug(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded bg-white"
                  >
                    {(categories.length > 0
                      ? categories
                      : [
                          { id: 'bangladesh', slug: 'bangladesh', nameBn: 'বাংলাদেশ', nameEn: 'Bangladesh' },
                          { id: 'video', slug: 'video', nameBn: 'ভিডিও', nameEn: 'Video' },
                        ]
                    ).map((cat) => (
                      <option key={cat.slug} value={cat.slug}>
                        {cat.nameBn} ({cat.nameEn})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  সংক্ষিপ্ত বিবরণ (Summary)
                </label>
                <textarea
                  rows={2}
                  value={postSummaryBn}
                  onChange={(e) => setPostSummaryBn(e.target.value)}
                  placeholder="লাইভ সম্প্রচারের সংক্ষিপ্ত বিবরণ লিখুন..."
                  className="w-full px-3 py-2 border border-slate-300 rounded"
                />
              </div>

              <div className="flex flex-wrap gap-4 pt-1">
                <label className="inline-flex items-center gap-2 min-h-[36px] cursor-pointer font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={postAddToSlider}
                    onChange={(e) => setPostAddToSlider(e.target.checked)}
                    className="w-4 h-4 accent-[#B91C1C]"
                  />
                  <span>৪:৩ টপ স্লাইডারেও প্রকাশ করুন</span>
                </label>
                <label className="inline-flex items-center gap-2 min-h-[36px] cursor-pointer font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={postIsBreaking}
                    onChange={(e) => setPostIsBreaking(e.target.checked)}
                    className="w-4 h-4 accent-[#B91C1C]"
                  />
                  <span>ব্রেকিং নিউজ হিসেবে চিহ্নিত করুন</span>
                </label>
              </div>

              <div className="pt-2">
                <button
                  type="button"
                  disabled={publishingPostLive}
                  onClick={() => void handlePublishRecordedLive()}
                  className="min-h-[44px] px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                  <span>
                    {publishingPostLive
                      ? 'ভিডিও আপলোড ও পাবলিশ হচ্ছে...'
                      : 'পোর্টালে ভিডিও নিউজ হিসেবে পাবলিশ করুন'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Broadcast Metadata & Mode Selection */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              লাইভ শিরোনাম (বাংলা) *
            </label>
            <input
              type="text"
              value={titleBn}
              onChange={(e) => setTitleBn(e.target.value)}
              placeholder="সময় রিপোর্ট সরাসরি সম্প্রচার"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Live Title (English) *
            </label>
            <input
              type="text"
              value={titleEn}
              onChange={(e) => setTitleEn(e.target.value)}
              placeholder="SOMOY REPORT Live Broadcast"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              লাইভ স্ক্রলিং টিকার / ব্রেকিং বার্তা (ঐচ্ছিক)
            </label>
            <input
              type="text"
              value={tickerText}
              onChange={(e) => setTickerText(e.target.value)}
              placeholder="যেমন: ঢাকার রাজপথ থেকে সরাসরি সংবাদ সম্মেলন..."
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              সঞ্চালক / প্রতিবেদক (ঐচ্ছিক)
            </label>
            <input
              type="text"
              value={presenterName}
              onChange={(e) => setPresenterName(e.target.value)}
              placeholder="যেমন: মাহমুদ রিয়াজ, সিনিয়র প্রতিবেদক"
              className="w-full px-3 py-2 border border-slate-300 rounded"
            />
          </div>
        </div>

        {/* Mode Tabs */}
        <div className="pt-2 border-t border-slate-200">
          <div className="text-xs font-bold text-[#0B1B36] mb-2.5">
            সম্প্রচারের মাধ্যম বেছে নিন:
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <button
              type="button"
              onClick={() => setMode('stream_url')}
              className={`p-3 rounded border text-left transition-colors ${
                mode === 'stream_url'
                  ? 'border-[#B91C1C] bg-red-50/60 text-[#0B1B36]'
                  : 'border-slate-200 hover:bg-slate-50 text-slate-600'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-bold">
                <Video className="w-4 h-4 text-[#B91C1C]" />
                <span>YouTube / FB / HLS লিংক</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                ইউটিউব লাইভ, ফেসবুক লাইভ বা `.m3u8` স্ট্রিম সরাসরি পেইজে প্রচার।
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMode('camera')}
              className={`p-3 rounded border text-left transition-colors ${
                mode === 'camera'
                  ? 'border-[#B91C1C] bg-red-50/60 text-[#0B1B36]'
                  : 'border-slate-200 hover:bg-slate-50 text-slate-600'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-bold">
                <Camera className="w-4 h-4 text-[#B91C1C]" />
                <span>সরাসরি ক্যামেরা / স্ক্রিন লাইভ</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                মোবাইল বা ল্যাপটপের ক্যামেরা ও মাইক দিয়ে এডমিন থেকেই লাইভ ও রেকর্ডিং করুন।
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMode('library_video')}
              className={`p-3 rounded border text-left transition-colors ${
                mode === 'library_video'
                  ? 'border-[#B91C1C] bg-red-50/60 text-[#0B1B36]'
                  : 'border-slate-200 hover:bg-slate-50 text-slate-600'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-bold">
                <Film className="w-4 h-4 text-[#B91C1C]" />
                <span>আপলোড / লাইব্রেরি ভিডিও লাইভ</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                আপলোড করা ভিডিও ফাইলকে সরাসরি লাইভ সম্প্রচার হিসেবে চালান।
              </p>
            </button>
          </div>
        </div>

        {/* Mode 1: Stream URL */}
        {mode === 'stream_url' && (
          <div className="space-y-4 pt-2">
            <div className="text-xs">
              <label className="block font-semibold text-slate-700 mb-1">
                Live Video / Stream URL (YouTube Live, Facebook Live, .m3u8, MP4)
              </label>
              <input
                type="url"
                value={streamUrl}
                onChange={(e) => setStreamUrl(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=... বা https://www.facebook.com/.../videos/... বা https://.../live.m3u8"
                className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
              />
            </div>

            {normalizedStreamUrl && classifiedPreview.kind === 'embed' && (
              <div className="aspect-video w-full max-w-2xl bg-black rounded overflow-hidden border border-slate-200">
                <iframe
                  key={classifiedPreview.src}
                  src={classifiedPreview.src}
                  title="Live Stream Preview"
                  allow="autoplay; encrypted-media; picture-in-picture; fullscreen; web-share"
                  allowFullScreen
                  className="w-full h-full border-0"
                />
              </div>
            )}

            {normalizedStreamUrl && classifiedPreview.kind === 'hls' && (
              <div className="aspect-video w-full max-w-2xl bg-black rounded overflow-hidden border border-slate-200">
                <video
                  ref={hlsPreviewRef}
                  controls
                  muted
                  playsInline
                  className="w-full h-full object-contain"
                />
              </div>
            )}

            {normalizedStreamUrl && classifiedPreview.kind === 'native' && (
              <div className="aspect-video w-full max-w-2xl bg-black rounded overflow-hidden border border-slate-200">
                <video
                  src={previewResolvedMedia.resolvedSrc || classifiedPreview.src}
                  controls
                  muted
                  playsInline
                  onError={() => void previewResolvedMedia.handleMediaError()}
                  className="w-full h-full object-contain"
                />
              </div>
            )}

            {normalizedStreamUrl && classifiedPreview.kind === 'none' && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-900 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <div>
                  এই লিংকটি এমবেড প্লেয়ার ছাড়া বাহ্যিক লাইভ লিংক কার্ড হিসেবে পেইজে দেখানো হবে। পোর্টালে সরাসরি ভিডিও চালাতে YouTube Live ভিডিওর মূল লিংক (<span className="font-mono">youtube.com/live/...</span> বা <span className="font-mono">youtube.com/watch?v=...</span>) অথবা Facebook <span className="font-mono">/videos/...</span> বা <span className="font-mono">.m3u8</span> লিংক দিন।
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={saving}
                onClick={() => void persistLiveState(true, 'stream_url', streamUrl)}
                className="min-h-[44px] px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
              >
                <Radio className="w-4 h-4" />
                <span>{saving ? 'চালু হচ্ছে...' : isLive ? 'লাইভ আপডেট করুন' : 'এখনই পেইজে লাইভ প্রচার করুন'}</span>
              </button>
              {isLive && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="min-h-[44px] px-4 py-2.5 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50"
                >
                  লাইভ বন্ধ করুন
                </button>
              )}
            </div>
          </div>
        )}

        {/* Mode 2: Direct Camera / Screen Live Studio */}
        {mode === 'camera' && (
          <div className="space-y-4 pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void startCapturePreview('camera', facingMode)}
                className="min-h-[40px] px-3.5 py-2 text-xs font-semibold bg-[#0B1B36] text-white rounded hover:bg-slate-800 inline-flex items-center gap-1.5"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>ক্যামেরা প্রিভিউ চালু</span>
              </button>
              <button
                type="button"
                onClick={() => void startCapturePreview('screen', facingMode)}
                className="min-h-[40px] px-3.5 py-2 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>স্ক্রিন শেয়ার প্রিভিউ</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = facingMode === 'environment' ? 'user' : 'environment';
                  setFacingMode(next);
                  if (previewActive && captureSource === 'camera') {
                    void startCapturePreview('camera', next);
                  }
                }}
                className="min-h-[40px] px-3 py-2 text-xs font-medium border border-slate-300 text-slate-700 rounded hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{facingMode === 'environment' ? 'ফ্রন্ট ক্যামেরা' : 'ব্যাক ক্যামেরা'}</span>
              </button>
              <button
                type="button"
                onClick={toggleMicMute}
                className={`min-h-[40px] px-3 py-2 text-xs font-medium border rounded inline-flex items-center gap-1.5 ${
                  micMuted
                    ? 'border-red-300 bg-red-50 text-red-700'
                    : 'border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {micMuted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                <span>{micMuted ? 'মাইক মিউট' : 'মাইক চালু'}</span>
              </button>
            </div>

            <div
              className={`relative w-full bg-slate-950 rounded overflow-hidden border border-slate-800 ${
                previewIsPortrait ? 'aspect-[9/16] max-w-[320px] mx-auto sm:mx-0' : 'aspect-video max-w-2xl'
              }`}
            >
              <video
                ref={videoPreviewRef}
                muted
                playsInline
                autoPlay
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setPreviewIsPortrait(v.videoHeight > v.videoWidth);
                  }
                }}
                onResize={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setPreviewIsPortrait(v.videoHeight > v.videoWidth);
                  }
                }}
                className="w-full h-full object-contain bg-black"
              />
              {!previewActive && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-slate-400 text-xs p-4 text-center">
                  <Camera className="w-8 h-8 mb-2 opacity-60" />
                  <span>উপরে “ক্যামেরা প্রিভিউ চালু” চাপুন অথবা সরাসরি “লাইভ শুরু করুন” ক্লিক করুন</span>
                </div>
              )}
              {broadcastingCamera && (
                <div className="absolute top-3 left-3 flex items-center gap-2 px-2.5 py-1 bg-[#B91C1C] text-white text-[11px] font-bold rounded-sm">
                  <span className="w-2 h-2 rounded-full bg-white animate-ping" />
                  <span>LIVE · {formattedClock}</span>
                  <span className="opacity-80 font-mono">({segmentsSent} chunks)</span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {!broadcastingCamera ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleGoLiveWithCamera()}
                  className="min-h-[44px] px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
                >
                  <Radio className="w-4 h-4" />
                  <span>{saving ? 'লাইভ চালু হচ্ছে...' : 'সরাসরি ক্যামেরা লাইভ শুরু করুন (GO LIVE)'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="min-h-[44px] px-5 py-2.5 text-xs font-bold bg-slate-900 hover:bg-black text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>ক্যামেরা লাইভ বন্ধ করুন</span>
                </button>
              )}
            </div>

            <p className="text-[11px] text-slate-500">
              দ্রষ্টব্য: মোবাইল রোটেট করলে পাবলিক লাইভ স্ক্রিন স্বয়ংক্রিয়ভাবে পোর্ট্রেট/ল্যান্ডস্কেপ অনুযায়ী পরিবর্তিত হবে এবং লাইভ বন্ধ করার সাথে সাথেই সম্পূর্ণ ভিডিও পোর্টালে পোস্ট করার অপশন পাবেন।
            </p>
          </div>
        )}

        {/* Mode 3: Library / Uploaded Video */}
        {mode === 'library_video' && (
          <div className="space-y-4 pt-2">
            <div className="flex flex-wrap items-center gap-3">
              <label className="px-4 py-2 text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-[#0B1B36] border border-slate-300 rounded cursor-pointer">
                {uploadingVideo ? 'ভিডিও আপলোড হচ্ছে...' : 'নতুন ভিডিও আপলোড করুন (MP4/WebM)'}
                <input
                  type="file"
                  accept="video/*"
                  disabled={uploadingVideo}
                  onChange={(e) => void handleUploadLiveVideoFile(e)}
                  className="hidden"
                />
              </label>

              {videoLibrary.length > 0 && (
                <select
                  value={streamUrl}
                  onChange={(e) => setStreamUrl(e.target.value)}
                  className="px-3 py-2 text-xs border border-slate-300 rounded max-w-sm"
                >
                  <option value="">-- মিডিয়া লাইব্রেরি থেকে ভিডিও বাছাই করুন --</option>
                  {videoLibrary.map((v) => (
                    <option key={v.id} value={v.url}>
                      {v.fileName}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="text-xs">
              <label className="block font-semibold text-slate-700 mb-1">
                নির্বাচিত ভিডিও ফাইল URL
              </label>
              <input
                type="text"
                value={streamUrl}
                onChange={(e) => setStreamUrl(e.target.value)}
                placeholder="/uploads/... বা যেকোনো সরাসরি MP4 ভিডিও লিংক"
                className="w-full px-3 py-2 border border-slate-300 rounded font-mono text-xs"
              />
            </div>

            {normalizedStreamUrl && (
              <div className="aspect-video w-full max-w-2xl bg-black rounded overflow-hidden border border-slate-200">
                <video
                  src={previewResolvedMedia.resolvedSrc || normalizedStreamUrl}
                  controls
                  muted
                  playsInline
                  onError={() => void previewResolvedMedia.handleMediaError()}
                  className="w-full h-full object-contain"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={saving || !streamUrl.trim()}
                onClick={() => void persistLiveState(true, 'library_video', streamUrl)}
                className="min-h-[44px] px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
              >
                <Radio className="w-4 h-4" />
                <span>{saving ? 'প্রচার হচ্ছে...' : 'এই ভিডিওটি লাইভ হিসেবে পেইজে প্রচার করুন'}</span>
              </button>
              {isLive && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="min-h-[44px] px-4 py-2.5 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50"
                >
                  লাইভ বন্ধ করুন
                </button>
              )}
            </div>
          </div>
        )}

        {(statusMsg || errorMsg) && (
          <div className="pt-2">
            {statusMsg && (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-900 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{statusMsg}</span>
              </div>
            )}
            {errorMsg && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded text-xs text-red-800 break-words whitespace-pre-wrap overflow-hidden">
                {errorMsg}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
