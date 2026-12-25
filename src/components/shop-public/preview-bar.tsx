/** Over every page of a shop that is seen through a preview link: that it is a draft, until when, and the way out. In the app's own plain look, not the shop's. */
import { getLocale, getTranslations } from 'next-intl/server';
import { previewVisit } from '@/lib/commerce/shop-preview-visit';

export async function PreviewBar({ handle, base, timeZone }: { handle: string; /** What links inside the shop start with here. */ base: string; timeZone: string }) {
  const visit = await previewVisit(handle);
  if (!visit) return null;
  const t = await getTranslations('ShopPublic.preview');
  const until = new Intl.DateTimeFormat(await getLocale(), { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(visit.expiresAt));
  return (
    <div role="region" aria-label={t('label')} className="flex flex-wrap items-center justify-center gap-x-4 bg-neutral-900 px-4 py-1 text-center text-sm text-white">
      <p className="py-1.5">{t('bar', { until })}</p>
      {/* A plain link: a prefetched one would end the preview by itself. */}
      <a href={`${base}/preview/end`} rel="nofollow" className="inline-flex min-h-11 items-center font-medium underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-white">{t('leave')}</a>
    </div>
  );
}
