'use client';

// The shared phone preview of a WhatsApp template: the shared PhoneFrame
// (components/ui/phone-frame) around the template bubble. Used by the campaign
// wizard, the campaign report and the template editor, so a template looks
// the same everywhere. flows/phone-frame and instagram/android-phone are
// older duplicates of the frame, still used by flows and Instagram.

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { PhoneFrame } from '@/components/ui/phone-frame';
import { TemplatePreview } from './template-preview';
import type { TemplateDraftInput } from './types';

export function TemplatePhonePreview({ template, empty, className }: {
  /** The template to draw; null shows `empty` inside the phone instead. */
  template: TemplateDraftInput | null;
  empty?: ReactNode;
  /** A narrower width for tight places; the height follows from it. */
  className?: string;
}) {
  const t = useTranslations('Campaigns.message');
  const { account } = useAuth();
  return (
    <PhoneFrame who={account?.name || t('yourBusiness')} className={className} chat={Boolean(template)}>
      {template ? <TemplatePreview template={template} bare /> : empty}
    </PhoneFrame>
  );
}
