'use client';

// P4 UI preview (System B): Instagram › Link in bio, a link page that needs no shop. Opened from the
// Instagram Home preview card; not in the nav yet. System A adds it to InstagramTool/routes/sections and
// wires the data (see src/components/instagram/preview/link-page-preview.tsx).

import { useTranslations } from 'next-intl';

import { LinkPagePreview } from '@/components/instagram/preview/link-page-preview';
import { PageHeader } from '@/components/ui/page-header';

export default function InstagramLinkPagePreviewPage() {
  const t = useTranslations('P4Preview.instagram');
  return (
    <div>
      <PageHeader title={t('linkPage.title')} subtitle={t('linkPage.description')} />
      <LinkPagePreview />
    </div>
  );
}
