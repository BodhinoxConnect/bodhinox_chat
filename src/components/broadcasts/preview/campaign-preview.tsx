'use client';

// P4 UI preview (System B): campaign gap features. Nothing here is saved or sent yet.
// - Delivery options on the send step: A/B test, automatic retry of failed messages, Meta's
//   Marketing Messages Lite route and an SMS backup. P4 UI preview: local state only; System A
//   adds the fields to the campaign create request and the worker.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { FlaskConical, MessageSquareText, RotateCcw, Zap } from 'lucide-react';
import { campaignAbTestPublicEnabled } from '@/lib/broadcasts/ab-test-flag';
import { Switch } from '@/components/ui/switch';
import { SegmentedControl } from '@/components/ui/segmented-control';

function OptionRow({ icon: Icon, title, hint, checked, onChange, children }: {
  icon: typeof Zap; title: string; hint: string; checked: boolean; onChange: (v: boolean) => void; children?: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon className="size-4" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
        <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
      </div>
      {checked && children && <div className="ml-10 flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

// P4 UI preview: sample approved templates for version B. System A uses the template list the wizard loads.
const SAMPLE_TEMPLATES = ['diwali_offer_v2', 'festive_sale_short', 'new_arrivals_photo'];

/** The send step's delivery options card. */
export function DeliveryOptionsCard() {
  const t = useTranslations('P4Preview.campaigns.delivery');
  const [ab, setAb] = useState(false);
  const [split, setSplit] = useState<'10' | '20' | '50'>('20');
  const [versionB, setVersionB] = useState(SAMPLE_TEMPLATES[0]);
  const [winner, setWinner] = useState<'read' | 'click' | 'reply'>('click');
  const [retry, setRetry] = useState(true);
  const [tries, setTries] = useState<'1' | '2' | '3'>('2');
  const [mmLite, setMmLite] = useState(false);
  const [sms, setSms] = useState(false);

  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">{t('title')}</p>
        <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">{t('previewTag')}</span>
      </div>
      {/* The real A/B test is chosen with the template once its switch is on. */}
      {!campaignAbTestPublicEnabled() && <OptionRow icon={FlaskConical} title={t('abTitle')} hint={t('abHint')} checked={ab} onChange={setAb}>
        <span className="text-xs text-muted-foreground">{t('abSplit')}</span>
        <SegmentedControl aria-label={t('abSplit')} value={split} onValueChange={setSplit}
          options={[{ value: '10', label: '10%' }, { value: '20', label: '20%' }, { value: '50', label: '50%' }]} />
        <select aria-label={t('abVersionB')} value={versionB} onChange={(e) => setVersionB(e.target.value)}
          className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {SAMPLE_TEMPLATES.map((name) => <option key={name} value={name}>{t('abVersionBOption', { name })}</option>)}
        </select>
        <span className="text-xs text-muted-foreground">{t('abWinner')}</span>
        <SegmentedControl aria-label={t('abWinner')} value={winner} onValueChange={setWinner}
          options={[{ value: 'read', label: t('abRead') }, { value: 'click', label: t('abClick') }, { value: 'reply', label: t('abReply') }]} />
      </OptionRow>}
      <OptionRow icon={RotateCcw} title={t('retryTitle')} hint={t('retryHint')} checked={retry} onChange={setRetry}>
        <span className="text-xs text-muted-foreground">{t('retryTries')}</span>
        <SegmentedControl aria-label={t('retryTries')} value={tries} onValueChange={setTries}
          options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }]} />
        <span className="text-xs text-muted-foreground">{t('retryGap')}</span>
      </OptionRow>
      <OptionRow icon={Zap} title={t('mmLiteTitle')} hint={t('mmLiteHint')} checked={mmLite} onChange={setMmLite} />
      <OptionRow icon={MessageSquareText} title={t('smsTitle')} hint={t('smsHint')} checked={sms} onChange={setSms} />
    </div>
  );
}
