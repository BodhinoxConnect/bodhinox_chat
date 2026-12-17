'use client';

// "Start from a template" on Home: three ready automations for the selected
// channel. Each card opens the channel's new-automation editor with that
// starter filled in (?template=); "See all" opens the Automation list with its
// template gallery (the New automation dialog) already open on that channel.

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ChevronRight, Clock, MessageCircle, PhoneCall, Users, type LucideIcon } from 'lucide-react';

import { AUTOMATION_TEMPLATES, templateOnChannel, type TemplateSlug } from '@/lib/automations/templates';
import { channelPath } from '@/lib/channels/routes';
import type { Channel } from '@/types';

const ORDER: readonly TemplateSlug[] = ['welcome_message', 'out_of_office', 'lead_qualifier', 'follow_up_reminder'];
const ICON: Record<TemplateSlug, LucideIcon> = {
  welcome_message: MessageCircle,
  out_of_office: Clock,
  lead_qualifier: Users,
  follow_up_reminder: PhoneCall,
};

/** The three starters offered for a channel, in gallery order. */
export function starterTemplates(channel: Channel): TemplateSlug[] {
  return ORDER.filter((slug) => templateOnChannel(AUTOMATION_TEMPLATES[slug], channel)).slice(0, 3);
}

/** The template gallery, open on a channel. */
export function galleryHref(channel: Channel): string {
  return `/automation?channel=${channel}&new=1`;
}

export function TemplateCarousel({ channel }: { channel: Channel }) {
  const t = useTranslations('Dashboard.templates');
  const tStarter = useTranslations('StarterAutomations');
  return (
    <section aria-labelledby="home-templates" data-testid="home-templates" className="space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <h3 id="home-templates" className="text-foreground text-[15px] font-semibold tracking-tight">{t('title')}</h3>
        <Link href={galleryHref(channel)} className="text-primary text-[13px] font-medium hover:underline">
          {t('seeAll')}
        </Link>
      </div>
      <ul className="-mx-1 flex snap-x gap-2.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
        {starterTemplates(channel).map((slug) => {
          const Icon = ICON[slug];
          return (
            <li key={slug} className="min-w-[13rem] flex-1 snap-start">
              <Link
                href={`${channelPath(channel, 'automationNew')}?template=${slug}`}
                data-template={slug}
                className="group border-border bg-card hover:bg-muted/60 flex h-full items-center gap-3 rounded-xl border p-3 transition-colors duration-150"
              >
                <span aria-hidden className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-[10px]">
                  <Icon className="size-4" />
                </span>
                <span className="text-foreground min-w-0 flex-1 truncate text-[13px] font-medium">{tStarter(`${slug}.name`)}</span>
                <ChevronRight aria-hidden className="text-muted-foreground size-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
