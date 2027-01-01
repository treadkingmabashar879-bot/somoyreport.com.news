import { doc, getDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import { resolvePublicImageUrl, resolvePublicOrigin } from './publicUrl';
import type { DistributionConfig } from '../types/news';

export interface DistributionChannelResult {
  channel: string;
  ok: boolean;
  detail: string;
}

export interface PublishNotifyPayload {
  id?: string;
  slug: string;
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
}

export async function triggerAutoDistribution(
  article: PublishNotifyPayload,
  overrideConfig?: Partial<DistributionConfig>
): Promise<{ ok: boolean; results: DistributionChannelResult[] }> {
  const currentUser = auth.currentUser;
  if (!currentUser || !article?.slug) {
    return { ok: false, results: [] };
  }

  try {
    const idToken = await currentUser.getIdToken();
    let configData: Partial<DistributionConfig> | undefined = overrideConfig;

    if (!configData) {
      const snap = await getDoc(doc(db, 'distribution_secrets', 'default')).catch(() => null);
      if (snap && snap.exists()) {
        configData = snap.data() as Partial<DistributionConfig>;
      }
    }

    const origin = resolvePublicOrigin();
    const resolvedImage = article.featuredImage
      ? resolvePublicImageUrl(article.featuredImage, true)
      : undefined;

    const resp = await fetch('/api/distribution/publish-notify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        baseUrl: origin,
        article: {
          ...article,
          featuredImage: resolvedImage || article.featuredImage || '',
        },
        config: {
          autoIndexOnPublish: configData?.autoIndexOnPublish ?? true,
          autoWebSubOnPublish: configData?.autoWebSubOnPublish ?? true,
          autoSocialWebhookOnPublish: configData?.autoSocialWebhookOnPublish ?? true,
          indexNowKey: configData?.indexNowKey || '',
          googleServiceAccountJson: configData?.googleServiceAccountJson || '',
          telegramBotToken: configData?.telegramBotToken || '',
          telegramChatId: configData?.telegramChatId || '',
          facebookPageId: configData?.facebookPageId || '',
          facebookPageAccessToken: configData?.facebookPageAccessToken || '',
          webhookUrl: configData?.webhookUrl || '',
        },
      }),
    });

    if (!resp.ok) {
      return { ok: false, results: [] };
    }
    const json = (await resp.json()) as { ok?: boolean; results?: DistributionChannelResult[] };
    return {
      ok: Boolean(json.ok),
      results: Array.isArray(json.results) ? json.results : [],
    };
  } catch {
    return { ok: false, results: [] };
  }
}
