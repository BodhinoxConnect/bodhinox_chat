import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('./lead-form-dialog', () => ({ LeadFormDialog: () => null }));

import { LeadFormsList, LeadFormsPanel } from './lead-forms-panel';

const wrap = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}
      getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      {node}
    </NextIntlClientProvider>,
  );

describe('LeadFormsList', () => {
  it('lists each form with a View leads button named after it, untitled forms by their id', () => {
    const html = wrap(<LeadFormsList forms={[{ id: '111', name: 'Spring offer' }, { id: '222', name: null }]} onViewLeads={() => {}} />);
    expect(html).toContain('Spring offer');
    expect(html).toContain('Ads.forms.unnamed');
    expect(html.match(/Ads\.forms\.viewLeads</g)).toHaveLength(2);
    expect(html).toContain('aria-label="Ads.forms.viewLeadsNamed"');
  });

  it('shows the empty state, with New form only when given', () => {
    expect(wrap(<LeadFormsList forms={[]} onViewLeads={() => {}} />)).toContain('Ads.forms.empty');
    const html = wrap(<LeadFormsList forms={[]} newForm={<button data-testid="ads-new-form">new</button>} onViewLeads={() => {}} />);
    expect(html).toContain('data-testid="ads-new-form"');
  });
});

describe('LeadFormsPanel', () => {
  it('starts loading the forms, with no rows or New form yet', () => {
    const member = wrap(<LeadFormsPanel canCreate={false} adding={false} onAddingChange={() => {}} onViewLeads={() => {}} />);
    expect(member).toContain('data-testid="ads-forms"');
    expect(member).not.toContain('ads-new-form');
  });
});
