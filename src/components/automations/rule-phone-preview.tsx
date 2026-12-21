'use client';

/**
 * The rules builder's right panel: what the rule sends, in order, in the same
 * handset the flow editor uses (wide screens). Message steps show as the
 * customer sees them; other steps as short system lines. Nothing is sent.
 * A saved rule also gets an Insights tab (AU12): its run count, its last run
 * and a link to the run log, from the automation row the editor loaded.
 */

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { History } from 'lucide-react';

import { PhoneBubble } from '@/components/flows/flow-preview';
import { PHONE_SKIN, PhoneFrame } from '@/components/flows/phone-frame';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useAuth } from '@/hooks/use-auth';
import { formatRelative } from '@/lib/automations/trigger-meta';
import { channelPath } from '@/lib/channels/routes';
import { rulePreview, type RulePreviewStep } from '@/lib/automations/rule-preview';
import type { Channel } from '@/types';

/** A saved rule's numbers, as GET /api/automations/[id] returns them. */
export interface RuleInsights {
  id: string;
  runs: number;
  lastRunAt: string | null;
}

export function RulePhonePreview({ steps, channel, insights }: { steps: RulePreviewStep[]; channel: Channel; insights?: RuleInsights }) {
  const t = useTranslations('Flows.builder.preview');
  const tb = useTranslations('Flows.builder.basic');
  const tq = useTranslations('Automations.builder.quick');
  const tSteps = useTranslations('Automations.builder.steps');
  const { account } = useAuth();
  const lines = useMemo(() => rulePreview(steps), [steps]);
  const [tab, setTab] = useState<'preview' | 'insights'>('preview');
  const showInsights = !!insights && tab === 'insights';
  // The flow phone keeps fixed colours (WhatsApp's dark chat, Instagram's light thread).
  return (
    <aside data-support-area="automation.rule-builder.phone" aria-label={tb('phoneTitle')} className="border-border bg-card-2 hidden shrink-0 flex-col items-center gap-3 border-l px-5 py-6 xl:flex xl:w-[340px] xl:overflow-y-auto">
      {insights ? (
        <SegmentedControl aria-label={tq('panel')} value={tab} onValueChange={setTab} className="self-stretch"
          options={[{ value: 'preview', label: tq('preview') }, { value: 'insights', label: tq('insights') }]} />
      ) : (
        <p className="text-muted-foreground self-start text-[11px] font-semibold tracking-wider uppercase">{tb('phoneTitle')}</p>
      )}
      {showInsights ? (
        <RuleInsightsPanel insights={insights} channel={channel} />
      ) : (
        <div data-testid="rule-phone" className="contents">
          <PhoneFrame channel={channel} title={account?.name || t('phoneBusiness')}
            subtitle={channel === 'instagram' ? t('phoneSubtitleInstagram') : t('phoneSubtitleWhatsapp')} className="w-[280px]">
            {lines.length === 0 ? (
              <p className={'m-auto px-4 text-center text-xs ' + PHONE_SKIN[channel].muted}>{t('phoneNoMessages')}</p>
            ) : (
              lines.map((line, i) => (line.kind === 'system' ? (
                <p key={i} className={'mx-auto max-w-[90%] text-center text-[11px] ' + PHONE_SKIN[channel].muted}>
                  {tSteps(line.step)}
                </p>
              ) : (
                <PhoneBubble key={i} channel={channel} active={false} t={t}
                  first={lines[i - 1]?.kind !== 'bot'} avatar={lines[i + 1]?.kind !== 'bot'}
                  message={{ id: i, from: 'bot', text: line.text, header: line.header, footer: line.footer, buttons: line.buttons, list: line.list, template: line.template }} />
              )))
            )}
          </PhoneFrame>
        </div>
      )}
    </aside>
  );
}

function RuleInsightsPanel({ insights, channel }: { insights: RuleInsights; channel: Channel }) {
  const tq = useTranslations('Automations.builder.quick');
  const tRelative = useTranslations('Automations.relative');
  return (
    <div className="flex w-full flex-col gap-3" data-testid="rule-insights">
      <dl className="grid grid-cols-2 gap-2">
        <div className="border-border bg-card rounded-xl border p-3">
          <dt className="text-muted-foreground text-xs">{tq('runs')}</dt>
          <dd className="text-foreground text-2xl font-semibold tabular-nums">{insights.runs}</dd>
        </div>
        <div className="border-border bg-card rounded-xl border p-3">
          <dt className="text-muted-foreground text-xs">{tq('lastRun')}</dt>
          <dd className="text-foreground mt-1.5 text-sm font-medium">{formatRelative(insights.lastRunAt, tRelative)}</dd>
        </div>
      </dl>
      <Link href={channelPath(channel, 'automationLogs', insights.id)}
        className="text-primary inline-flex items-center gap-1.5 self-start text-sm font-medium hover:underline">
        <History className="size-4" aria-hidden />
        {tq('runLog')}
      </Link>
    </div>
  );
}
