import type { LanguageCode } from '../types/news';

const VIEW_BUMPS_STORAGE_KEY = 'cdp_article_view_bumps_v1';
const MAX_TRACKED_VIEW_BUMPS = 250;

interface StoredViewBump {
  minViews: number;
  updatedAt: number;
}

function readViewBumpMap(): Record<string, StoredViewBump> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(VIEW_BUMPS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, StoredViewBump>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeViewBumpMap(map: Record<string, StoredViewBump>) {
  if (typeof window === 'undefined') return;
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_TRACKED_VIEW_BUMPS);
    window.localStorage.setItem(VIEW_BUMPS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // ignore storage quota errors
  }
}

export function getEffectiveArticleViews(articleId?: string, rawViews?: number | null): number {
  const base = typeof rawViews === 'number' && Number.isFinite(rawViews) && rawViews >= 0 ? Math.floor(rawViews) : 0;
  if (!articleId || typeof window === 'undefined') return base;
  const map = readViewBumpMap();
  const entry = map[articleId];
  if (!entry || typeof entry.minViews !== 'number') return base;
  return Math.max(base, entry.minViews);
}

export function recordArticleViewLocally(articleId: string, currentRawViews?: number | null): number {
  const base =
    typeof currentRawViews === 'number' && Number.isFinite(currentRawViews) && currentRawViews >= 0
      ? Math.floor(currentRawViews)
      : 0;
  if (typeof window === 'undefined' || !articleId) return base + 1;

  const map = readViewBumpMap();
  const prevMin = map[articleId]?.minViews || 0;
  const nextCount = Math.max(base, prevMin) + 1;
  map[articleId] = { minViews: nextCount, updatedAt: Date.now() };
  writeViewBumpMap(map);
  return nextCount;
}

export function formatArticleViews(
  views: number | undefined | null,
  lang: LanguageCode,
  style: 'compact' | 'full' | 'number' = 'compact'
): string {
  const safe = typeof views === 'number' && Number.isFinite(views) && views >= 0 ? Math.floor(views) : 0;
  const formattedNumber = safe.toLocaleString(lang === 'bn' ? 'bn-BD' : 'en-US');

  if (style === 'number') {
    return formattedNumber;
  }
  if (style === 'full') {
    return lang === 'bn'
      ? `${formattedNumber} জন দেখেছেন`
      : `${formattedNumber} ${safe === 1 ? 'view' : 'views'}`;
  }
  return lang === 'bn'
    ? `${formattedNumber} ভিউ`
    : `${formattedNumber} ${safe === 1 ? 'view' : 'views'}`;
}
