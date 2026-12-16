// v1.1-i screens: nothing while useConsentV2 says off; the settings are read-only for everyone but admins.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsentEvent, ConsentPolicy } from '@/lib/contacts/consent-events';

const h = vi.hoisted(() => ({ canEdit: true, policy: null as ConsentPolicy | null }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canEdit }));
vi.mock('@/hooks/use-consent-v2', () => ({ useConsentPolicy: () => h.policy, useConsentV2: () => h.policy !== null, rememberConsentPolicy: () => {} }));

import { ConsentEventList, ConsentHistory } from '@/components/inbox/consent';
import en from '../../../messages/en.json';
import { ConsentPolicySection } from './consent-policy-section';

const markup = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
beforeEach(() => { h.canEdit = true; h.policy = { opt_out_blocks: 'all_automated', policy_version: '2027-01' }; });

describe('consent status screens (v1.1-i)', () => {
  it('render nothing while the switch is off', () => {
    h.policy = null;
    expect(markup(<ConsentPolicySection />)).toBe('');
    expect(markup(<ConsentHistory contactId="c" />)).toBe('');
  });

  it('let an admin change the strength and label', () => {
    const html = markup(<ConsentPolicySection />);
    expect(html).toContain('id="consent-policy"');
    expect(html).toContain('value="2027-01"');
    expect(html).toContain('Flows, rules, AI replies and the away message stop too.');
    expect(html).toMatch(/<button[^>]*>\s*Save/);
  });

  it('show other members the values only', () => {
    h.canEdit = false;
    const html = markup(<ConsentPolicySection />);
    expect(html).toContain('Only admins can change these settings.');
    expect(html.match(/<input[^>]*id="consent-policy-version"[^>]*>/)?.[0]).toContain('disabled');
    expect(html).not.toMatch(/<button[^>]*>\s*Save/);
  });

  it('keep the history closed until asked for, then list it', () => {
    expect(markup(<ConsentHistory contactId="c" />)).toContain('aria-expanded="false"');
    expect(markup(<ConsentEventList events={[]} />)).toContain('No changes recorded yet');
    const event: ConsentEvent = { id: 'e', channel: 'web_chat', kind: 'privacy', state: 'opted_in', source: 'form', policy_version: 'v2', created_at: '2027-02-13T10:00:00Z' };
    const html = markup(<ConsentEventList events={[event]} />);
    for (const text of ['Website chat', 'Privacy', 'Agreed', 'Website form', 'Privacy wording v2', 'Feb 13, 2027']) expect(html).toContain(text);
  });
});
