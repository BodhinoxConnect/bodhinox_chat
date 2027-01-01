// What the campaign wizard's phone preview shows: the chosen template with
// {{1}}, {{2}}… filled from the member's mappings and a sample contact.
// Pure, so the substitution rules are tested without rendering.

import type { MessageTemplate } from '@/types';
import type { TemplateDraftInput } from '@/components/templates/types';
import { SAMPLE_PICK, withPick } from '@/lib/commerce/product-picks-config';
import { ONE_TIME_CODE_TOKEN, SAMPLE_ONE_TIME_CODE } from '@/lib/flows/one-time-code-config';
import { cardVariableKey } from '@/lib/whatsapp/template-send-params';

export type PreviewMapping = { type: string; value: string; fallback?: string };

/** The contact whose values fill the preview: the newest contact, or none yet. */
export interface PreviewSample {
  contact: { name?: string | null; phone?: string | null; email?: string | null; company?: string | null } | null;
  /** That contact's custom field values, by custom field id. */
  customValues: ReadonlyMap<string, string>;
  /** The first CSV row's values, by column, when the audience is a CSV. */
  csv?: Record<string, string>;
}

/**
 * The value one mapped variable shows in the preview, or '' when it is not
 * known (nothing mapped yet, or the sample contact has no such value): the
 * preview then keeps the {{n}} chip. A person without a value gets the mapping's fallback text (v3.1-a).
 */
export function previewValue(mapping: PreviewMapping | undefined, sample: PreviewSample): string {
  const own = ownValue(mapping, sample);
  return own.trim() ? own : (mapping?.type !== 'static' && mapping?.value && mapping.fallback?.trim()) || own;
}

function ownValue(mapping: PreviewMapping | undefined, sample: PreviewSample): string {
  if (!mapping || !mapping.value) return '';
  switch (mapping.type) {
    case 'static':
      return withPick(mapping.value.replaceAll(ONE_TIME_CODE_TOKEN, SAMPLE_ONE_TIME_CODE), SAMPLE_PICK);
    case 'field': {
      const c = sample.contact;
      if (!c) return '';
      const fields: Record<string, string | null | undefined> = { name: c.name, phone: c.phone, email: c.email, company: c.company };
      return fields[mapping.value] ?? '';
    }
    case 'custom_field':
      return sample.customValues.get(mapping.value) ?? '';
    case 'csv_column':
      return sample.csv?.[mapping.value] ?? '';
    default:
      return '';
  }
}

/** Highest {{n}} in a text, so the sample array covers every placeholder. */
function maxVar(text: string | null | undefined): number {
  let max = 0;
  for (const m of (text ?? '').matchAll(/\{\{(\d+)\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

/**
 * The template as the preview draws it: body (and carousel card) samples come
 * from the wizard's mappings; a variable with no value keeps the template's
 * own approved sample, so the preview never shows less than before.
 */
export function previewTemplate(
  template: MessageTemplate,
  variables: Record<string, PreviewMapping>,
  sample: PreviewSample,
  /** The first chosen product of a product template: WhatsApp shows its picture. */
  productName?: string,
): TemplateDraftInput {
  const base = template as unknown as TemplateDraftInput;
  const stored = template.sample_values?.body ?? [];
  const body = Array.from({ length: maxVar(template.body_text) }, (_, i) =>
    previewValue(variables[String(i + 1)], sample) || stored[i] || '');
  const cards = (base.cards ?? []).map((card, index) => {
    const storedCard = card.sample_values?.body ?? [];
    return {
      ...card,
      sample_values: {
        ...card.sample_values,
        body: Array.from({ length: maxVar(card.body_text) }, (_, i) =>
          previewValue(variables[cardVariableKey(index, i + 1)], sample) || storedCard[i] || ''),
      },
    };
  });
  return {
    ...base,
    language: template.language ?? 'en_US',
    sample_values: { ...(template.sample_values ?? {}), body },
    ...(base.cards ? { cards } : {}),
    ...(productName ? { product_name: productName } : {}),
  };
}
