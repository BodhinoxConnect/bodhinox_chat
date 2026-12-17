'use client';

// The Message card of a campaign report (Campaigns redesign): the message as
// the customer saw it, as a chat bubble, with the campaign's values filled in.
// WhatsApp campaigns render their template (header, body, footer, buttons);
// Instagram campaigns render their text. Read-only.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import type { AbVersionResult } from '@/lib/broadcasts/ab-results';
import type { Broadcast, MessageTemplate } from '@/types';
import { createClient } from '@/lib/data/client';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { TemplatePreview } from '@/components/templates/template-preview';
import type { TemplateDraftInput } from '@/components/templates/types';
import { PhoneFrame, TextBubble } from './broadcast-display';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';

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
    out[index] = m.type === 'static' ? String(m.value ?? '')
      : m.type === 'custom_field' ? `{${labels.customField}}`
        : `{${String(m.value ?? '')}}`;
  }
  return Array.from(out, (v) => v ?? '');
}

/** `versions`: the messages of an A/B campaign, shown one at a time; without them the campaign's own template. */
export function BroadcastMessageCard({ broadcast, versions }: {
  broadcast: Broadcast;
  versions?: Pick<AbVersionResult, 'id' | 'label' | 'template_name' | 'template_language' | 'template_variables'>[];
}) {
  const t = useTranslations('Campaigns.message');
  const tAb = useTranslations('Campaigns.abTest');
  const { account } = useAuth();
  const instagram = broadcast.channel === 'instagram';
  const [versionId, setVersionId] = useState<string | null>(null);
  const version = versions?.find((v) => v.id === versionId) ?? versions?.[0];
  const { template_name: name, template_language: language, template_variables: variables } = version ?? broadcast;
  // The row read for one template; another version's template shows as loading until its own row arrives.
  const key = `${name}:${language}`;
  const [loaded, setLoaded] = useState<{ key: string; template: MessageTemplate | null } | null>(null);
  const current = loaded?.key === key ? loaded : null;
  const template = current?.template;

  useEffect(() => {
    if (instagram) return;
    let cancelled = false;
    createClient()
      .from('message_templates')
      .select('*')
      .eq('name', name)
      .eq('language', language)
      .limit(1)
      .then(({ data }: { data: MessageTemplate[] | null }) => {
        if (!cancelled) setLoaded({ key, template: data?.[0] ?? null });
      }, () => { if (!cancelled) setLoaded({ key, template: null }); });
    return () => { cancelled = true; };
  }, [instagram, name, language, key]);

  const samples = bodySamples(variables, { customField: t('customField') });

  return (
    <section data-support-area="campaigns.broadcast-detail.message" className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4" aria-labelledby="campaign-message-title">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id="campaign-message-title" className="text-base font-semibold text-foreground">{t('title')}</h3>
        <small className="truncate text-xs text-muted-foreground">{instagram ? t('textMessage') : name}</small>
      </div>
      {versions && version && (
        <SegmentedControl size="sm" aria-label={tAb('version')} value={version.id} onValueChange={setVersionId}
          options={versions.map((v) => ({ value: v.id, label: tAb('versionLabel', { label: v.label }) }))} />
      )}
      {instagram ? (
        <PhoneFrame who={account?.name || t('yourBusiness')}>
          <TextBubble text={broadcast.message_text ?? ''} emptyLabel={t('empty')} />
        </PhoneFrame>
      ) : !current ? (
        <div className="h-40 animate-pulse rounded-xl bg-muted" aria-label={t('loading')} />
      ) : template ? (
        <TemplatePreview
          template={{
            ...(template as unknown as TemplateDraftInput),
            language: template.language ?? language,
            sample_values: { ...(template.sample_values ?? {}), body: samples.length ? samples : template.sample_values?.body },
          }}
        />
      ) : (
        <p className="text-sm text-muted-foreground">{t('templateMissing')}</p>
      )}
    </section>
  );
}
