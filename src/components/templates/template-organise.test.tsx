import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import type { MessageTemplate } from '@/types';
import { ArchivedTemplates, TemplateArchivedButton, TemplateBulkBar, TemplateOrganiseBadges, TemplateSelect, type TemplateOrganise } from './template-organise';

// What each state draws. Clicking through it is e2e/template-organise.spec.ts.
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const template = (id: string, over: Partial<MessageTemplate> = {}) =>
  ({ id, user_id: 'u', name: `tpl_${id}`, category: 'Marketing', language: 'en_US', body_text: 'Hi', created_at: '', ...over }) as MessageTemplate;
const organise = (over: Partial<TemplateOrganise> = {}): TemplateOrganise => ({
  enabled: true, oneTap: false, products: false, help: false, unpause: false, selected: new Set(), toggle: vi.fn(), selectAll: vi.fn(), clear: vi.fn(), keepOnly: vi.fn(),
  archived: [], deleting: [], stalled: [], teams: [{ id: 'x', name: 'Sales' }], limits: new Map(), showArchived: false, setShowArchived: vi.fn(),
  busy: false, run: vi.fn(), ...over,
});
const a = template('a'), b = template('b');

describe('template organise screens', () => {
  it('draw nothing while the tools are off for the member', () => {
    const off = organise({ enabled: false, selected: new Set(['a']), archived: [a], stalled: [b] });
    expect(render(<><TemplateSelect organise={off} template={a} /><TemplateBulkBar organise={off} shown={[a]} rows={[a]} />
      <TemplateArchivedButton organise={off} /><TemplateOrganiseBadges organise={off} template={{ ...a, delete_error: 'in_use' }} /></>)).toBe('');
  });

  it('offers the bulk actions once something is selected', () => {
    expect(render(<TemplateBulkBar organise={organise()} shown={[a, b]} rows={[a, b]} />)).not.toContain('template-bulk-bar');
    const html = render(<TemplateBulkBar organise={organise({ selected: new Set(['a']) })} shown={[a, b]} rows={[a, b]} />);
    for (const text of ['1 selected', 'Archive', 'Limit to teams', 'Delete']) expect(html).toContain(text);
  });

  it('shows the teams of a limited template and why a delete stopped', () => {
    const html = render(<TemplateOrganiseBadges organise={organise({ limits: new Map([['a', ['x']]]) })} template={{ ...a, delete_error: 'meta_refused' }} />);
    expect(html).toContain('Teams: Sales');
    expect(html).toContain('Meta refused');
  });

  it('counts a dead delete with the archived ones and not as being deleted', () => {
    const html = render(<TemplateArchivedButton organise={organise({ stalled: [a], deleting: [b] })} />);
    expect(html).toContain('Archived (1)');
    expect(html).toContain('Being deleted (1)');
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('offers Try again for a dead delete, with every text in %s', (locale) => {
    const html = render(<ArchivedTemplates organise={organise({ stalled: [a], archived: [b] })} />, locale);
    expect(html).toContain('stalled-deletes');
    expect(html).toContain('tpl_a');
    expect(html).toContain('tpl_b');
    expect(html).not.toContain('organise.');
    if (locale === 'en') expect(html).toContain('aria-label="Delete tpl_a again"');
  });
});
