'use client';

import { useTranslations } from 'next-intl';
import { templateTtlUiEnabled, ttlParts } from '@/lib/whatsapp/template-ttl';

/** A delivery time limit in words ("10 minutes"); `t` is the Settings.templates translator. */
export function formatTtl(seconds: number, t: ReturnType<typeof useTranslations<'Settings.templates'>>): string {
  const { unit, n } = ttlParts(seconds);
  return t(`ttl.${unit}`, { n });
}

/** The read-only line about a template's delivery time limit. Nothing while the switch is off or Meta's default applies. */
export function TemplateTtlNote({ seconds }: { seconds: number | null | undefined }) {
  const t = useTranslations('Settings.templates');
  if (!templateTtlUiEnabled() || seconds == null) return null;
  return <p className="text-xs text-muted-foreground">{t('ttl.note', { duration: formatTtl(seconds, t) })}</p>;
}
