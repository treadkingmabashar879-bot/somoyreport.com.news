import React, { useCallback, useEffect, useRef, useState } from 'react';
import { deleteDoc, doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import Hls from 'hls.js';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ExternalLink,
  Film,
  Mic,
  MicOff,
  Monitor,
  Radio,
  RefreshCw,
  Square,
  Video,
} from 'lucide-react';
import { usePortal } from '../../context/PortalContext';
import { auth, db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { useResolvedMediaSrc } from '../../lib/mediaBlobResolver';
import { isSupportedVideoFile, uploadMediaFile } from '../../lib/mediaUpload';
import { isSafeUrl } from '../../lib/sanitize';
import { classifyVideoSource, normalizeStreamUrl } from '../../lib/videoUtils';
import type { LiveBroadcastMode, LiveStreamConfig, MediaItem } from '../../types/news';

interface LiveStudioPanelProps {
  mediaItems: MediaItem[];
  onRefresh: () => Promise<void>;
  onNavigatePublic: (path: string) => void;
}

const LIVE_SEGMENT_SLOTS = 6;
const MAX_FIRESTORE_SEGMENT_RAW_BYTES = 520 * 1024;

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

export function LiveStudioPanel({
  mediaItems,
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
  const [captureSource, setCaptureSource] = useState<'camera' | 'screen'>('camera');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('environment');
  const [micMuted, setMicMuted] = useState(false);
  const [broadcastingCamera, setBroadcastingCamera] = useState(false);
  const [segmentsSent, setSegmentsSent] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);

  const hydratedFromLiveRef = useRef(false);
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const hlsPreviewRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const activeRecorderRef = useRef<MediaRecorder | null>(null);
  const segmentLoopActiveRef = useRef(false);
  const loopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const segmentSeqRef = useRef<number>(Math.floor(Date.now() / 1000));
  const consecutiveSegmentFailuresRef = useRef(0);

  const videoLibrary = mediaItems.filter((m) => m.type === 'video');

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
        } catch (formatted) {
          setErrorMsg(formatted instanceof Error ? formatted.message : 'লাইভ সেভ করতে ব্যর্থ।');
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [user, isAdmin, mode, streamUrl, titleBn, titleEn, tickerText, presenterName, posterUrl, liveStream?.isLive, refreshAuthProfile]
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
          video: { facingMode: nextFacing, width: { ideal: 960 }, height: { ideal: 540 } },
          audio: true,
        });
      }

      stream.getAudioTracks().forEach((t) => {
        t.enabled = !micMuted;
      });
      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          stopCameraTracks();
        };
      });
      mediaStreamRef.current = stream;
      setCaptureSource(source);
      setPreviewActive(true);

      if (videoPreviewRef.current) {
        videoPreviewRef.current.srcObject = stream;
        void videoPreviewRef.current.play().catch(() => {});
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

  const uploadLiveSegment = useCallback(async (blob: Blob, mimeType: string) => {
    const currentUser = auth.currentUser;
    if (!currentUser || blob.size < 256) return;

    const cleanMime = (mimeType.split(';')[0] || 'video/webm').slice(0, 100);
    segmentSeqRef.current += 1;
    const seq = segmentSeqRef.current;
    const slot = seq % LIVE_SEGMENT_SLOTS;

    let anyOk = false;
    let lastErrText = '';

    // 1. Primary cross-instance Firestore relay so Vercel / multi-instance public viewers always receive live segments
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

    // 2. Also push to server relay endpoint for localhost / single-container low-latency streaming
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

    const mimeType = pickSupportedRecorderMime();
    segmentSeqRef.current = Math.floor(Date.now() / 1000);
    consecutiveSegmentFailuresRef.current = 0;
    setSegmentsSent(0);
    segmentLoopActiveRef.current = true;
    setBroadcastingCamera(true);
    runSegmentLoop(stream, mimeType);
  };

  const handleStopAllLive = async () => {
    stopCameraTracks();
    const ok = await persistLiveState(false);

    // Clean up relay buffers in background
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

  const handleUploadLiveVideoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user) return;
    if (!isSupportedVideoFile(file)) {
      setErrorMsg('দয়া করে সঠিক ভিডিও ফাইল (MP4, WebM, MOV) বেছে নিন।');
      e.target.value = '';
      return;
    }
    if (file.size > 38 * 1024 * 1024) {
      setErrorMsg('ভিডিও ফাইল ৩৮ এমবি-র কম হতে হবে। বড় লাইভ ভিডিওর জন্য YouTube Live বা Facebook Live লিংক ব্যবহার করুন।');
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
          Super Admin-কে Admin Users প্যানেল থেকে আপনার রোল <strong>Editor</strong> বা <strong>Super Admin</strong> করে দিতে বলুন, তারপর নিচের বাটনে চাপুন।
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
            className={`px-3 py-2 text-xs font-semibold rounded inline-flex items-center gap-1.5 border ${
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
              className="px-4 py-2 text-xs font-bold bg-white text-red-900 rounded hover:bg-red-50 inline-flex items-center gap-1.5"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>লাইভ বন্ধ করুন</span>
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}
      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-800 break-words whitespace-pre-wrap overflow-hidden">
          {errorMsg}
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
                মোবাইল বা ল্যাপটপের ক্যামেরা ও মাইক দিয়ে এডমিন থেকেই লাইভ করুন।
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
                  allow="autoplay; encrypted-media; picture-in-picture"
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
                className="px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
              >
                <Radio className="w-4 h-4" />
                <span>{saving ? 'চালু হচ্ছে...' : isLive ? 'লাইভ আপডেট করুন' : 'এখনই পেইজে লাইভ প্রচার করুন'}</span>
              </button>
              {isLive && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="px-4 py-2.5 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50"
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
                className="px-3.5 py-2 text-xs font-semibold bg-[#0B1B36] text-white rounded hover:bg-slate-800 inline-flex items-center gap-1.5"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>ক্যামেরা প্রিভিউ চালু</span>
              </button>
              <button
                type="button"
                onClick={() => void startCapturePreview('screen', facingMode)}
                className="px-3.5 py-2 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50 inline-flex items-center gap-1.5"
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
                className="px-3 py-2 text-xs font-medium border border-slate-300 text-slate-700 rounded hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{facingMode === 'environment' ? 'ফ্রন্ট ক্যামেরা' : 'ব্যাক ক্যামেরা'}</span>
              </button>
              <button
                type="button"
                onClick={toggleMicMute}
                className={`px-3 py-2 text-xs font-medium border rounded inline-flex items-center gap-1.5 ${
                  micMuted
                    ? 'border-red-300 bg-red-50 text-red-700'
                    : 'border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {micMuted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                <span>{micMuted ? 'মাইক মিউট' : 'মাইক চালু'}</span>
              </button>
            </div>

            <div className="relative aspect-video w-full max-w-2xl bg-slate-950 rounded overflow-hidden border border-slate-800">
              <video
                ref={videoPreviewRef}
                muted
                playsInline
                autoPlay
                className="w-full h-full object-cover"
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
                  className="px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
                >
                  <Radio className="w-4 h-4" />
                  <span>{saving ? 'লাইভ চালু হচ্ছে...' : 'সরাসরি ক্যামেরা লাইভ শুরু করুন (GO LIVE)'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="px-5 py-2.5 text-xs font-bold bg-slate-900 hover:bg-black text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>ক্যামেরা লাইভ বন্ধ করুন</span>
                </button>
              )}
            </div>

            <p className="text-[11px] text-slate-500">
              দ্রষ্টব্য: এই ট্যাবটি খোলা থাকা অবস্থায় ক্যামেরা/স্ক্রিন লাইভ চলবে। ট্যাব বন্ধ করলে বা হাজার হাজার দর্শকের বড় ইভেন্টের জন্য YouTube Live বা Facebook Live লিংক মোড ব্যবহার করা সবচেয়ে ভালো।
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
                className="px-5 py-2.5 text-xs font-bold bg-[#B91C1C] hover:bg-red-800 text-white rounded inline-flex items-center gap-2 disabled:opacity-50"
              >
                <Radio className="w-4 h-4" />
                <span>{saving ? 'প্রচার হচ্ছে...' : 'এই ভিডিওটি লাইভ হিসেবে পেইজে প্রচার করুন'}</span>
              </button>
              {isLive && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStopAllLive()}
                  className="px-4 py-2.5 text-xs font-semibold border border-slate-300 text-slate-700 rounded hover:bg-slate-50"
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
