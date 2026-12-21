'use client';

// An Instagram campaign as the customer sees it: the flow preview's Instagram handset with the text as a
// Direct message. Used by the campaign wizard and the campaign page, as TemplatePhonePreview is for WhatsApp.

import { useTranslations } from 'next-intl';
import { PHONE_SKIN, PhoneAvatar, PhoneFrame } from '@/components/flows/phone-frame';
import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import { PersonalText } from './broadcast-display';

export function InstagramPhonePreview({ text, sampleName, emptyLabel }: { text: string; sampleName?: string | null; emptyLabel: string }) {
  const t = useTranslations('Campaigns');
  const { account } = useAuth();
  const who = account?.name || t('message.yourBusiness');
  return (
    // As large as the WhatsApp campaign phone (components/ui/phone-frame).
    <PhoneFrame channel="instagram" title={who} subtitle={t('channels.instagram')} className="mx-auto h-[590px] w-[280px] rounded-[40px] border-[8px] shadow-xl">
      <div className="flex max-w-[92%] items-end gap-1.5 self-start">
        <PhoneAvatar channel="instagram" initial={who} />
        <p className={cn('min-w-0 rounded-[18px] px-3 py-2 text-[13px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]', PHONE_SKIN.instagram.incoming)}>
          <PersonalText text={text} sampleName={sampleName} emptyLabel={emptyLabel} />
        </p>
      </div>
    </PhoneFrame>
  );
}
