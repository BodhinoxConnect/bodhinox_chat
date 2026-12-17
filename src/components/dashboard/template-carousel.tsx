'use client';

// "Start from a template" on Home: three ready automations for the selected
// channel, each with the message it sends as the customer sees it. A card opens
// the channel's new-automation editor with that starter filled in (?template=);
// "See all" opens the Automation list with its template gallery already open on
// that channel.

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Clock, MessageCircle, PhoneCall, Users, type LucideIcon } from 'lucide-react';

import { PHONE_SKIN } from '@/components/flows/phone-frame';
import { AUTOMATION_TEMPLATES, templateOnChannel, type TemplateSlug } from '@/lib/automations/templates';
import { channelPath } from '@/lib/channels/routes';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';

const ORDER: readonly TemplateSlug[] = ['welcome_message', 'out_of_office', 'lead_qualifier', 'follow_up_reminder'];
const ICON: Record<TemplateSlug, LucideIcon> = {
  welcome_message: MessageCircle,
  out_of_office: Clock,
  lead_qualifier: Users,
  follow_up_reminder: PhoneCall,
};
/** Each starter keeps its own soft color, so the row reads at a glance. */
const TINT: Record<TemplateSlug, string> = {
  welcome_message: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  out_of_office: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  lead_qualifier: 'bg-violet-500/12 text-violet-700 dark:text-violet-300',
  follow_up_reminder: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
};

/** The three starters offered for a channel, in gallery order. */
export function starterTemplates(channel: Channel): TemplateSlug[] {
  return ORDER.filter((slug) => templateOnChannel(AUTOMATION_TEMPLATES[slug], channel)).slice(0, 3);
}

/** The template gallery, open on a channel. */
export function galleryHref(channel: Channel): string {
  return `/automation?channel=${channel}&new=1`;
}

/** `tabs`: the channel picker, when no card above already shows it. */
export function TemplateCarousel({ channel, tabs }: { channel: Channel; tabs?: ReactNode }) {
  const t = useTranslations('Dashboard.templates');
  const tStarter = useTranslations('StarterAutomations');
  const skin = PHONE_SKIN[channel];
  return (
    <section aria-labelledby="home-templates" data-testid="home-templates" className="@container space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="home-templates" className="text-foreground text-[17px] font-semibold tracking-tight">{t('title')}</h2>
        <div className="flex items-center gap-3">
          {tabs}
          <Link href={galleryHref(channel)} className="text-primary text-[13px] font-medium hover:underline">
            {t('seeAll')}
          </Link>
        </div>
      </div>
      <ul className="grid gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
        {starterTemplates(channel).map((slug) => {
          const Icon = ICON[slug];
          return (
            <li key={slug} className="@md:last:odd:col-span-2 @2xl:last:odd:col-span-1">
              <Link
                href={`${channelPath(channel, 'automationNew')}?template=${slug}`}
                data-template={slug}
                className="group border-border bg-card hover:border-primary/50 focus-visible:ring-ring/50 flex h-full flex-col overflow-hidden rounded-xl border outline-none transition-colors duration-150 focus-visible:ring-2"
              >
                {/* The message the customer gets, as it looks in their chat. */}
                <span className={cn('border-border flex h-24 items-end overflow-hidden border-b px-3 py-2.5', skin.wallpaper)}>
                  <span className={cn('max-w-[92%] rounded-xl rounded-bl-sm px-3 py-2 text-[13px] leading-snug', skin.incoming)}>
                    <span className="line-clamp-3">{tStarter(`${slug}.text`)}</span>
                  </span>
                </span>
                <span className="flex flex-1 items-start gap-2.5 px-3.5 py-3">
                  <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', TINT[slug])}>
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="text-foreground group-hover:text-primary block text-sm font-semibold transition-colors duration-150">{tStarter(`${slug}.name`)}</span>
                    <span className="text-muted-foreground mt-0.5 line-clamp-2 text-[13px] leading-snug">{tStarter(`${slug}.description`)}</span>
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
