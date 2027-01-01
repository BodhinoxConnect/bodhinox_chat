import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [], loading: false }), numberLabel: () => '' }));
vi.mock('./lead-form-dialog', () => ({ LeadFormDialog: () => null }));

import {
  followupRequest, LeadFollowupDailyLimit, LeadFollowupFields, parseDailyLimit, toFollowupDraft, withSavedRule,
} from './lead-followup-dialog';
import { LeadFormsList, LeadFormsPanel } from './lead-forms-panel';
import { LeadSheetFields, spreadsheetIdOf, toSheetDraft } from './lead-sheet-dialog';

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

  it('fits a phone: the state sits under the name and both buttons are named icons below sm', () => {
    const html = wrap(<LeadFormsList forms={forms.slice(0, 1)} onViewLeads={() => {}} followup={{ isOn: () => true, onOpen: () => {} }} />);
    const [text, trailing] = html.split('relative z-1 flex flex-wrap');
    expect(text).toContain('Ads.forms.followup.on<');
    expect(trailing).not.toContain('Ads.forms.followup.on<');
    const buttons = trailing.match(/<button.*?<\/button>/g)!;
    expect(buttons).toHaveLength(2);
    for (const [i, name] of ['followup.buttonNamed', 'viewLeadsNamed'].entries()) {
      expect(buttons[i]).toContain(`aria-label="Ads.forms.${name}"`);
      expect(buttons[i]).toMatch(/<svg[^>]*sm:hidden/);
      expect(buttons[i]).toContain('<span class="max-sm:hidden">');
      expect(buttons[i]).toContain('max-sm:size-11');
    }
    // With the switch off the row is as before: one text button.
    const off = wrap(<LeadFormsList forms={forms.slice(0, 1)} onViewLeads={() => {}} />);
    expect(off).not.toContain('max-sm:');
    expect(off.match(/<button.*?<\/button>/g)).toEqual([expect.stringMatching(/>Ads\.forms\.viewLeads<\/button>$/)]);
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

describe('daily limit of the auto-replies', () => {
  const field = (value: string, disabled = false) =>
    /<input[^>]*data-testid="lead-followup-daily-limit"[^>]*>/.exec(wrap(<LeadFollowupDailyLimit value={value} disabled={disabled} onChange={() => {}} />))![0];

  it('shows the saved limit, read-only for a member who is not an admin', () => {
    expect(field('200')).toContain('value="200"');
    expect(field('200')).not.toContain(' disabled=""');
    expect(field('200', true)).toContain(' disabled=""');
    expect(field('0')).toContain('aria-invalid="true"');
  });

  it('accepts only a whole number from 1 to 5000 (Save is disabled for anything else)', () => {
    expect(['1', '200', '5000'].map(parseDailyLimit)).toEqual([1, 200, 5000]);
    for (const value of ['', ' ', '0', '-1', '5001', '1.5', 'x']) expect(parseDailyLimit(value), value).toBeNull();
  });

  it('is sent with the rule only when changed, and the next form starts from the saved one', () => {
    const draft = { ...toFollowupDraft(undefined), templateKey: 'hello|en', variableMap: { 1: 'email', 2: 'ad_name' } };
    expect(followupRequest('111', draft, 1, { shown: 200, typed: 200 })).not.toHaveProperty('dailyLimit');
    expect(followupRequest('111', draft, 1, { shown: 200, typed: 50 })).toEqual({
      formId: '111', enabled: false, templateName: 'hello', templateLanguage: 'en', whatsappConfigId: null, variableMap: { 1: 'email' }, consentConfirmed: false, dailyLimit: 50,
    });
    const rule = { formId: '111', enabled: true, templateName: 'hello', templateLanguage: 'en', whatsappConfigId: null, variableMap: {}, consentConfirmedAt: null };
    const before = { rules: [], templates: [], fields: [], dailyLimit: 200 };
    const after = withSavedRule(before, '111', rule, 50);
    expect(after).toEqual({ ...before, rules: [rule], dailyLimit: 50 });
    // Removing a rule leaves the limit alone.
    expect(withSavedRule(after, '111', null)).toEqual({ ...before, dailyLimit: 50 });
  });
});

describe('Google Sheet of a form (AD_LEAD_SHEET_ENABLED)', () => {
  const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  it('adds the row menu and a state only while on', () => {
    const forms = [{ id: '111', name: 'Spring offer' }, { id: '222', name: null }, { id: '333', name: 'Old' }];
    const off = wrap(<LeadFormsList forms={forms} onViewLeads={() => {}} />);
    expect(off).not.toContain('sheet.');
    expect(off).not.toContain('Ads.actionsFor');
    const html = wrap(<LeadFormsList forms={forms} onViewLeads={() => {}}
      sheet={{ stateOf: (id) => (id === '111' ? 'on' : id === '222' ? 'attention' : null), onOpen: () => {} }} />);
    expect(html.match(/Ads\.forms\.sheet\.on</g)).toHaveLength(1);
    expect(html.match(/Ads\.forms\.sheet\.attention</g)).toHaveLength(1);
    expect(html.match(/aria-label="Ads\.actionsFor"/g)).toHaveLength(3);
  });

  it('takes the link from the browser or the id, and nothing else', () => {
    for (const link of [ID, ` ${ID} `, `https://docs.google.com/spreadsheets/d/${ID}`, `https://docs.google.com/spreadsheets/d/${ID}/edit?gid=0#gid=0`, `https://docs.google.com/spreadsheets/u/1/d/${ID}/edit`])
      expect(spreadsheetIdOf(link), link).toBe(ID);
    for (const link of ['', 'https://example.com/', `https://evil.example/spreadsheets/d/${ID}`, `https://docs.google.com/document/d/${ID}/edit`])
      expect(spreadsheetIdOf(link), link).toBeNull();
  });

  it('starts from the saved rule and marks a wrong link', () => {
    const draft = toSheetDraft({ formId: '111', enabled: false, spreadsheetId: ID, sheet: 'Leads', problem: null });
    expect(draft).toEqual({ link: `https://docs.google.com/spreadsheets/d/${ID}`, sheet: 'Leads', enabled: false });
    expect(wrap(<LeadSheetFields draft={draft} disabled={false} onChange={() => {}} />)).toContain('Ads.forms.sheet.linkHint');
    const wrong = wrap(<LeadSheetFields draft={{ ...draft, link: 'https://example.com' }} disabled={false} onChange={() => {}} />);
    expect(wrong).toContain('Ads.forms.sheet.linkInvalid');
    expect(wrong).toContain('aria-invalid="true"');
  });
});

describe('LeadFormsPanel', () => {
  it('starts loading the forms, with no rows or New form yet', () => {
    const member = wrap(<LeadFormsPanel canCreate={false} adding={false} onAddingChange={() => {}} onViewLeads={() => {}} />);
    expect(member).toContain('data-testid="ads-forms"');
    expect(member).not.toContain('ads-new-form');
  });
});
