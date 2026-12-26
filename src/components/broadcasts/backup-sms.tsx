'use client';

// v2.3-d: the backup SMS of a WhatsApp campaign: the shared form with what a campaign may fill in, and the line on the campaign's page.
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { sampleValue, type SmsSample } from '@/components/broadcasts/sms/sms-preview';
import { FallbackRuleForm, type FallbackForm, type FallbackRefusal } from '@/components/sms/fallback-rule';
import { fetchCampaignFallback } from '@/lib/broadcasts/campaign-client';
import type { CampaignFallbackView } from '@/lib/broadcasts/campaign-fallback';
import { CAMPAIGN_FIELDS, countsAsMarketing, sendFallbackUiEnabled } from '@/lib/fallback/flag';
import type { SmsTag } from '@/lib/sms/types';

const KINDS = ['static', 'stop_link', 'field', 'custom_field'] as const;
/** The DLT tag a contact field fits; for another one the SMS would be refused for every person. */
const TAG_OF: Record<(typeof CAMPAIGN_FIELDS)[number], SmsTag> = { name: 'alphanumeric', company: 'alphanumeric', email: 'email', phone: 'cbn' };

export function CampaignBackupForm({ value, onChange, category, refusal, sample }: {
  value: FallbackForm | null; onChange: (value: FallbackForm | null) => void;
  /** Of the WhatsApp template. */
  category: string | null | undefined;
  refusal: FallbackRefusal | null; sample: Pick<SmsSample, 'contact' | 'customValues'>;
}) {
  const tp = useTranslations('Broadcasts.wizard.personalize');
  const tf = useTranslations('Contacts.redesign.fields');
  return (
    <FallbackRuleForm value={value} onChange={onChange} marketing={countsAsMarketing(category)} kinds={KINDS} withMax refusal={refusal}
      fields={CAMPAIGN_FIELDS.map((f) => ({ value: f, tag: TAG_OF[f], label: `${tp('typeContact')}: ${f === 'company' ? tf('company') : tp(`fieldMap.${f}`)}` }))}
      sampleOf={(v) => sampleValue(v, { ...sample, origin: typeof window === 'undefined' ? '' : window.location.origin })} />
  );
}

const COUNTS = ['waiting', 'sent', 'delivered', 'failed', 'needs_review', 'not_sent'] as const;

/** "Backup SMS: 12 waiting, 230 sent, …", read again whenever `loaded` changes (the page's campaign row). Nothing for a campaign without a rule. */
export function BackupSmsLine({ broadcastId, loaded }: { broadcastId: string; loaded: unknown }) {
  const [counts, setCounts] = useState<CampaignFallbackView['counts'] | null>(null);
  useEffect(() => {
    if (!loaded || !sendFallbackUiEnabled()) return;
    let live = true;
    // An extra: a failed read leaves the line as it is.
    fetchCampaignFallback(broadcastId).then((view) => { if (live) setCounts(view?.counts ?? null); }, () => undefined);
    return () => { live = false; };
  }, [broadcastId, loaded]);
  return counts && <BackupSmsCounts counts={counts} />;
}

export function BackupSmsCounts({ counts }: { counts: CampaignFallbackView['counts'] }) {
  const t = useTranslations('Sms.backup');
  const format = useFormatter();
  // A number stays on one line with its word.
  const parts = COUNTS.filter((key) => counts[key] > 0).map((key) => t(`counts.${key}`, { count: counts[key] }).replaceAll(' ', '\u00a0'));
  return (
    <p data-testid="backup-sms-line" className="text-sm break-words text-muted-foreground tabular-nums">
      {t('line', { parts: parts.length ? format.list(parts, { type: 'unit' }) : t('none') })}
    </p>
  );
}
