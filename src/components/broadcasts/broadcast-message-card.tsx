'use client';

// A campaign's message as the customer sees it: a phone, WhatsApp's with the
// template (header, body, footer, buttons) or Instagram's with the text, the
// campaign's values filled in. Read-only.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { AbVersionResult } from '@/lib/broadcasts/ab-results';
import type { Broadcast, MessageTemplate } from '@/types';
import { fetchSentTemplates } from '@/lib/whatsapp/sent-templates-client';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { TemplatePhonePreview } from '@/components/templates/template-phone-preview';
import type { TemplateDraftInput } from '@/components/templates/types';
import { cn } from '@/lib/utils';
import { storedInstagramContent } from '@/lib/broadcasts/instagram-content-flag';
import { InstagramPhonePreview } from './instagram-phone-preview';
import { SmsPreview, storedSmsText } from './sms/sms-preview';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { SAMPLE_PICK, withPick } from '@/lib/commerce/product-picks-config';
import { ONE_TIME_CODE_TOKEN, SAMPLE_ONE_TIME_CODE } from '@/lib/flows/one-time-code-config';

type Mapping = { type?: string; value?: string };

/**
 * Sample values for the template body from the campaign's variable mappings:
 * a fixed value shows as itself, a per-contact value as its {field} token.
 * Exported for tests.
 */
export function bodySamples(variables: Record<string, unknown> | undefined, labels: { customField: string }): string[] {
  if (!variables) return [];
  const keys = Object.keys(variables).filter((k) => k !== CAMPAIGN_SEND_EXTRAS_KEY && /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
  const out: string[] = [];
  for (const key of keys) {
    const m = variables[key] as Mapping | null;
    const index = Number(key) - 1;
    if (!m || typeof m !== 'object') continue;
    out[index] = m.type === 'static' ? withPick(String(m.value ?? '').replaceAll(ONE_TIME_CODE_TOKEN, SAMPLE_ONE_TIME_CODE), SAMPLE_PICK)
      : m.type === 'custom_field' ? `{${labels.customField}}`
        : `{${String(m.value ?? '')}}`;
  }
  return Array.from(out, (v) => v ?? '');
}

/** `versions`: the messages of an A/B campaign, shown one at a time; without them the campaign's own template. */
export function BroadcastMessageCard({ broadcast, versions, className }: {
  broadcast: Broadcast;
  className?: string;
  versions?: Pick<AbVersionResult, 'id' | 'label' | 'template_name' | 'template_language' | 'template_variables'>[];
}) {
  const t = useTranslations('Campaigns.message');
  const tAb = useTranslations('Campaigns.abTest');
  const instagram = broadcast.channel === 'instagram', sms = broadcast.channel === 'sms';
  // Backlog 69: a saved message, or the flow it starts, instead of a text.
  const content = instagram ? storedInstagramContent(broadcast.template_variables) : null;
  const [versionId, setVersionId] = useState<string | null>(null);
  const version = versions?.find((v) => v.id === versionId) ?? versions?.[0];
  const { template_name: name, template_language: language, template_variables: variables } = version ?? broadcast;
  // The row read for one template; another version's template shows as loading until its own row arrives.
  const key = `${name}:${language}`;
  const [loaded, setLoaded] = useState<{ key: string; template: MessageTemplate | null } | null>(null);
  const current = loaded?.key === key ? loaded : null;
  const template = current?.template;

  useEffect(() => {
    if (instagram || sms) return;
    let cancelled = false;
    fetchSentTemplates({ broadcast: broadcast.id }, [name])
      .then((rows) => {
        if (!cancelled) setLoaded({ key, template: rows.find((row) => row.language === language) ?? null });
      }, () => { if (!cancelled) setLoaded({ key, template: null }); });
    return () => { cancelled = true; };
  }, [instagram, sms, broadcast.id, name, language, key]);

  const samples = bodySamples(variables, { customField: t('customField') });

  return (
    <section data-support-area="campaigns.broadcast-detail.message" className={cn('flex min-w-0 flex-col items-center gap-3', className)} aria-labelledby="campaign-message-title">
      <h2 id="campaign-message-title" className="sr-only">{t('title')}</h2>
      {versions && version && (
        <SegmentedControl size="sm" aria-label={tAb('version')} value={version.id} onValueChange={setVersionId}
          options={versions.map((v) => ({ value: v.id, label: tAb('versionLabel', { label: v.label }) }))} />
      )}
      {sms ? (
        <SmsPreview sender={null} text={storedSmsText(variables, { customField: t('customField'), stopLink: t('stopLink') })} emptyLabel={t('empty')} />
      ) : instagram ? (
        <InstagramPhonePreview text={broadcast.message_text ?? ''} emptyLabel={content?.kind === 'flow' ? t('startsFlow', { name: content.name }) : t('empty')}
          saved={content && content.kind !== 'flow' ? content.payload : undefined} />
      ) : (
        <TemplatePhonePreview
          empty={current
            ? <p className="m-auto px-4 text-center text-xs text-muted-foreground">{t('templateMissing')}</p>
            : <div className="mt-auto h-32 w-4/5 animate-pulse rounded-xl bg-foreground/10" aria-label={t('loading')} />}
          template={template ? {
            ...(template as unknown as TemplateDraftInput),
            language: template.language ?? language,
            sample_values: { ...(template.sample_values ?? {}), body: samples.length ? samples : template.sample_values?.body },
          } : null}
        />
      )}
      <small className="max-w-full truncate text-xs text-muted-foreground">{sms ? t('sms') : instagram ? content?.name ?? t('textMessage') : name}</small>
    </section>
  );
}
