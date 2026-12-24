'use client';

/**
 * Settings › Website chat › Preview (v1.2-w4): the real chat frame in preview mode (?preview=1: a
 * sample conversation, no requests, no storage, no messages to the parent). The frame may be framed
 * by the app itself (frame-ancestors 'self'). Off or without the plan feature, a hint instead.
 */
import { useTranslations } from 'next-intl';
import { SettingsBlock, SettingsGroup } from '../settings-row';

export function WidgetPreview({ publicKey, enabled, available }: { publicKey: string; enabled: boolean; available: boolean }) {
  const t = useTranslations('Webchat.settings');
  return (
    <SettingsGroup title={t('previewTitle')} footer={enabled && available ? t('previewHint') : undefined}>
      <SettingsBlock>
        {enabled && available ? (
          <iframe src={`/widget/frame/${publicKey}?preview=1`} title={t('previewTitle')} sandbox="allow-scripts allow-same-origin"
            width={380} height={560} loading="lazy" className="mx-auto block max-w-full rounded-2xl border border-border shadow-sm"
            data-testid="webchat-preview" />
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="webchat-preview-unavailable">{t('previewUnavailable')}</p>
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}
