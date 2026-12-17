// The scheduled trigger's "who gets it" block: English as it was before it moved to the catalogue, Hindi
// without message paths, and the stored audience the same in every language.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Control = { options: { value: string; label: string }[]; onValueChange: (value: string) => void };
const h = vi.hoisted(() => ({ selects: [] as Control[], segmented: [] as Control[] }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (props: Control) => { h.selects.push(props); return null; } }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: (props: Control) => { h.segmented.push(props); return null; } }));

import { mergeMessages } from '@/lib/i18n/fallback';
import { ScheduledRecipients } from './automation-builder';

// Read, not imported: a partial catalogue and its merge need no literal types here.
const read = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), 'messages', `${locale}.json`), 'utf8'));
const en = read('en');
const hi = read('hi');
const CATALOGUES = { en, hi: mergeMessages(en, hi) };
const FIELD = { type: 'custom_field', customField: { fieldId: 'f1', operator: 'is', value: 'x' } };

beforeEach(() => { h.selects.length = 0; h.segmented.length = 0; });

function render(locale: keyof typeof CATALOGUES, config: Record<string, unknown>, onChange = vi.fn()) {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={CATALOGUES[locale]}>
      <ScheduledRecipients config={config} onChange={onChange} />
    </NextIntlClientProvider>,
  );
  return { html, onChange, labels: [...h.selects, ...h.segmented].flatMap((control) => control.options.map((option) => option.label)) };
}

describe('ScheduledRecipients', () => {
  it('keeps its English wording', () => {
    const tags = render('en', { audience: { type: 'tags', tagIds: [] } });
    for (const text of ['Scheduled recipients', 'Match any selected tag', 'Create a contact tag in Settings first.', 'Choose recipients for messages']) {
      expect(tags.html).toContain(text);
    }
    h.selects.length = 0;
    const field = render('en', { audience: FIELD });
    expect(field.html).toContain('aria-label="Recipient field value"');
    expect(field.html).toContain('placeholder="Value to match"');
    expect(field.labels).toEqual([
      'No contacts (webhook only)', 'All contacts', 'Contacts with selected tags', 'Contacts matching a custom field',
      en.Automations.builder.recipients.segment, 'Choose a custom field', 'Equals', 'Does not equal', 'Contains',
    ]);
  });

  it.each([{ type: 'tags', tagIds: [] }, FIELD])('shows Hindi and no message path for %j', (audience) => {
    const { html, labels } = render('hi', { audience });
    expect(html).toContain(hi.Automations.builder.recipients.title);
    expect(html).not.toContain('Automations.builder');
    for (const label of labels) expect(label).toMatch(/[\u0900-\u097F]/);
  });

  it.each(['en', 'hi'] as const)('stores the same audience from a %s screen', (locale) => {
    const { onChange } = render(locale, { audience: FIELD });
    const [who] = h.selects;
    const [comparison] = h.segmented;
    expect(who.options.map((option) => option.value)).toEqual(['none', 'all', 'tags', 'custom_field', 'segment']);
    for (const option of who.options) who.onValueChange(option.value);
    for (const option of comparison.options) comparison.onValueChange(option.value);
    expect(onChange.mock.calls.map(([config]) => config.audience)).toEqual([
      undefined,
      { type: 'all' },
      { type: 'tags', tagIds: [] },
      { type: 'custom_field', customField: { fieldId: '', operator: 'is', value: '' } },
      { type: 'segment', segmentId: '' },
      FIELD,
      { type: 'custom_field', customField: { ...FIELD.customField, operator: 'is_not' } },
      { type: 'custom_field', customField: { ...FIELD.customField, operator: 'contains' } },
    ]);
  });
});
