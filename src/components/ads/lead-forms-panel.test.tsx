import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [], loading: false }), numberLabel: () => '' }));
vi.mock('./lead-form-dialog', () => ({ LeadFormDialog: () => null }));

import { LeadFollowupFields, toFollowupDraft } from './lead-followup-dialog';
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

describe('auto-reply (AD_LEAD_FOLLOWUP_ENABLED)', () => {
  const forms = [{ id: '111', name: 'Spring offer' }, { id: '222', name: null }];
  it('shows no Auto-reply button while off, and each form with its state while on', () => {
    expect(wrap(<LeadFormsList forms={forms} onViewLeads={() => {}} />)).not.toContain('followup');
    const html = wrap(<LeadFormsList forms={forms} onViewLeads={() => {}} followup={{ isOn: (id) => id === '111', onOpen: () => {} }} />);
    expect(html.match(/Ads\.forms\.followup\.button</g)).toHaveLength(2);
    expect(html.match(/Ads\.forms\.followup\.on</g)).toHaveLength(1);
    expect(html.match(/Ads\.forms\.followup\.off</g)).toHaveLength(1);
  });

  it('keeps Enable disabled until the consent box is ticked', () => {
    const enable = (consentConfirmed: boolean, disabled = false) => {
      const html = wrap(<LeadFollowupFields draft={{ ...toFollowupDraft(undefined), consentConfirmed }} templates={[]} fields={[]} numbers={[]}
        disabled={disabled} onChange={() => {}} />);
      return /<[^>]*data-testid="lead-followup-enable"[^>]*>/.exec(html)![0];
    };
    expect(enable(false)).toContain('data-disabled');
    expect(enable(true)).not.toContain('data-disabled');
    // A member who is not an admin sees it read-only.
    expect(enable(true, true)).toContain('data-disabled');
  });
});

describe('LeadFormsPanel', () => {
  it('starts loading the forms, with no rows or New form yet', () => {
    const member = wrap(<LeadFormsPanel canCreate={false} onViewLeads={() => {}} />);
    expect(member).toContain('data-testid="ads-forms"');
    expect(member).not.toContain('ads-new-form');
  });
});
