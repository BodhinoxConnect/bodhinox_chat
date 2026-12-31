'use client';

// The app's own error page has a link home; this one must not.
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

export default function HandoffError({ retry }: { error: unknown; retry: () => void }) {
  const t = useTranslations('MobileHandoff');
  return (
    <Button variant="outline" onClick={() => retry()}>{t('errors.generic')}</Button>
  );
}
