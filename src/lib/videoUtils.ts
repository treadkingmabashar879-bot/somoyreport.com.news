import { isSafeUrl } from './sanitize';

export type ClassifiedVideoSource =
  | { kind: 'native'; src: string }
  | { kind: 'hls'; src: string }
  | { kind: 'embed'; src: string }
  | { kind: 'none' };

const NATIVE_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv|ogg|3gp)(?:$|[?#])/i;
const HLS_STREAM_EXT_RE = /\.m3u8(?:$|[?#])/i;

export function normalizeStreamUrl(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('/') ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('firestore:')
  ) {
    return trimmed;
  }
  if (/^(?:www\.|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/:?#]|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function extractYouTubeId(rawUrl?: string | null): string | null {
  const normalized = normalizeStreamUrl(rawUrl);
  if (!normalized || !isSafeUrl(normalized)) return null;
  try {
    const parsed = new URL(
      normalized,
      typeof window !== 'undefined' ? window.location.origin : 'https://localhost'
    );
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('youtube.com') && host !== 'youtu.be' && !host.endsWith('.youtu.be')) {
      return null;
    }

    let videoId = '';
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      videoId = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
    } else if (parsed.pathname.startsWith('/embed/')) {
      videoId = parsed.pathname.replace('/embed/', '').split('/')[0] || '';
    } else if (parsed.pathname.startsWith('/shorts/')) {
      videoId = parsed.pathname.replace('/shorts/', '').split('/')[0] || '';
    } else if (parsed.pathname.startsWith('/live/')) {
      videoId = parsed.pathname.replace('/live/', '').split('/')[0] || '';
    } else if (parsed.pathname.startsWith('/v/')) {
      videoId = parsed.pathname.replace('/v/', '').split('/')[0] || '';
    } else {
      videoId = parsed.searchParams.get('v') || '';
    }

    return videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId) ? videoId : null;
  } catch {
    return null;
  }
}

export function isPortraitVideoUrl(rawUrl?: string | null): boolean {
  const normalized = normalizeStreamUrl(rawUrl);
  if (!normalized) return false;
  try {
    const parsed = new URL(
      normalized,
      typeof window !== 'undefined' ? window.location.origin : 'https://localhost'
    );
    const path = parsed.pathname.toLowerCase();
    return path.includes('/shorts/') || path.includes('/reel/') || path.includes('/reels/');
  } catch {
    return false;
  }
}

export function getVideoPosterThumbnail(rawUrl?: string | null): string | null {
  const ytId = extractYouTubeId(rawUrl);
  if (ytId) {
    return `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
  }
  return null;
}

export function withVideoPreviewFrame(src: string): string {
  if (!src || src.startsWith('data:') || src.startsWith('blob:') || src.includes('#')) return src;
  return `${src}#t=0.1`;
}

export function classifyVideoSource(rawUrl?: string | null): ClassifiedVideoSource {
  const normalized = normalizeStreamUrl(rawUrl);
  if (!normalized) return { kind: 'none' };
  if (!normalized.startsWith('firestore:') && !isSafeUrl(normalized)) return { kind: 'none' };

  if (HLS_STREAM_EXT_RE.test(normalized)) {
    return { kind: 'hls', src: normalized };
  }

  // Direct uploaded files or direct MP4/WebM/MOV/M4V/OGG links
  if (
    normalized.startsWith('firestore:') ||
    normalized.startsWith('/uploads/') ||
    NATIVE_VIDEO_EXT_RE.test(normalized)
  ) {
    return { kind: 'native', src: normalized };
  }

  const ytId = extractYouTubeId(normalized);
  if (ytId) {
    return {
      kind: 'embed',
      src: `https://www.youtube.com/embed/${ytId}?rel=0&playsinline=1&enablejsapi=1`,
    };
  }

  // Convert common Vimeo and Facebook Live/Video share URLs into safe embed URLs
  try {
    const parsed = new URL(
      normalized,
      typeof window !== 'undefined' ? window.location.origin : 'https://localhost'
    );
    const host = parsed.hostname.toLowerCase();

    if (host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const channelMatch = parsed.pathname.match(/^\/channel\/(UC[a-zA-Z0-9_-]{10,40})\/live\/?$/);
      if (channelMatch) {
        return {
          kind: 'embed',
          src: `https://www.youtube.com/embed/live_stream?channel=${channelMatch[1]}&rel=0&playsinline=1&enablejsapi=1`,
        };
      }
      return { kind: 'none' };
    }

    if (host.includes('vimeo.com') && !host.includes('player.vimeo.com')) {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
      if (/^\d+$/.test(id)) {
        return {
          kind: 'embed',
          src: `https://player.vimeo.com/video/${id}`,
        };
      }
    }

    if (
      (host.includes('facebook.com') || host.includes('fb.watch')) &&
      !parsed.pathname.includes('/plugins/video.php')
    ) {
      if (parsed.pathname.startsWith('/share/')) {
        return { kind: 'none' };
      }
      return {
        kind: 'embed',
        src: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
          normalized
        )}&show_text=false&width=1280`,
      };
    }
  } catch {
    // fall through
  }

  return { kind: 'embed', src: normalized };
}
