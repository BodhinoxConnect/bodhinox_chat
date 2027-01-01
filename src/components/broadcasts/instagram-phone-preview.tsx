'use client';

// An Instagram campaign as the customer sees it: the flow preview's Instagram handset with the text as a
// Direct message, or (backlog 69) its saved card or button message. Used by the campaign wizard and the campaign page, as TemplatePhonePreview is for WhatsApp.

import { useTranslations } from 'next-intl';
import { PHONE_SKIN, PhoneAvatar, PhoneFrame } from '@/components/flows/phone-frame';
import { useAuth } from '@/hooks/use-auth';
import { cardViews, IgButtonsPreview, IgCardsPreview } from '@/components/inbox/instagram-template-preview';
import { cn } from '@/lib/utils';
import { PersonalText } from './broadcast-display';

export function InstagramPhonePreview({ text, sampleName, emptyLabel, saved }: { text: string; sampleName?: string | null; emptyLabel: string; /** A saved message's payload, instead of the text. */ saved?: unknown }) {
  const t = useTranslations('Campaigns');
  const { account } = useAuth();
  const who = account?.name || t('message.yourBusiness');
  const message = saved as { cards?: unknown; text?: string; buttons?: { type?: string; title?: string }[] } | null | undefined;
  return (
    // As large as the WhatsApp campaign phone (components/ui/phone-frame).
    <PhoneFrame channel="instagram" title={who} subtitle={t('channels.instagram')} className="mx-auto w-[280px]">
      <div className="flex max-w-[92%] items-end gap-1.5 self-start">
        <PhoneAvatar channel="instagram" initial={who} />
        {message?.cards ? <div className="min-w-0"><IgCardsPreview cards={cardViews(message.cards)} className="[&>div]:max-w-full" /></div>
          : message ? <IgButtonsPreview text={message.text ?? ''} buttons={(message.buttons ?? []).map((b) => ({ title: b.title ?? '', link: b.type === 'web_url' }))} />
        : <p className={cn('min-w-0 rounded-[18px] px-3 py-2 text-[13px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]', PHONE_SKIN.instagram.incoming)}>
          <PersonalText text={text} sampleName={sampleName} emptyLabel={emptyLabel} />
        </p>}
      </div>
    </PhoneFrame>
  );
}
