// Voice health page: what it says with no data, without Plivo, and with problems. Green only while Plivo's records
// are up to date; never a phone number. ca3-a: its price and usage parts, for billing. The price of 600 paise is invented.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

// A server render runs no effects, so the page's first state (its data) is given here instead of by the fetch.
const h = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    // The first state that begins with null: the segmented control above it may keep a state of its own.
    const given = initial === null ? h.data : undefined;
    if (given !== undefined) h.data = undefined;
    return react.useState(given === undefined ? initial : given);
  };
  return { ...react, default: { ...react, useState }, useState };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
const url = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams(url.query) }));

import en from '../../../../../messages/en.json';
import type { PlatformRole } from '@/lib/platform/permissions';
import type { PlatformVoiceHealth, PlatformVoicePrice, PlatformVoiceProblemRow, PlatformVoiceUsageDay, PlatformVoiceWindow } from '@/types/platform';
import { PlatformRoleProvider } from '../../_components/platform-role';
import PlatformVoicePage from './page';
import { PriceView } from './price-section';
import { UsageView } from './usage-section';

const WINDOW: PlatformVoiceWindow = { completed: 0, missed: 0, failed: 0, unknown: 0, confirmed: 0, notConfirmed: 0, cannotCheck: 0, unseenExpected: 0,
  unseenOther: 0, ambiguous: 0, settledLater: 0, disagrees: 0, durationGap: 0, busy: 0, indiaBlock: 0 };
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const health = (over: Partial<PlatformVoiceHealth> = {}, summary: Partial<PlatformVoiceHealth['summary']> = {}): PlatformVoiceHealth => ({
  check: 'ok', hasCalls: true, problems: [], truncated: false, ...over,
  summary: { readTo: '2026-12-23T09:58:00.000Z', lastOkAt: '2026-12-23T09:59:00.000Z', lastError: null, lastErrorAt: null, lastWebhookAt: null,
    lines: { pending: 0, active: 1, paused: 0 }, liveNow: 0, day: WINDOW, week: WINDOW, reply: { calls: 0, p50Ms: null, p95Ms: null }, ...summary },
});
const problem = (over: Partial<PlatformVoiceProblemRow>): PlatformVoiceProblemRow => ({ at: '2026-12-23T09:00:00.000Z', accountId: ACCOUNT, accountName: 'Acme',
  kind: 'not_confirmed', providerCode: null, callUuid: null, answered: null, rowExpected: null, callStatus: 'completed', callId: ACCOUNT, ...over });

function render(data: PlatformVoiceHealth, role: PlatformRole = 'support') {
  h.data = role === 'billing' ? undefined : data;
  return html(<PlatformRoleProvider role={role}><PlatformVoicePage /></PlatformRoleProvider>);
}
function html(children: React.ReactNode) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      {children}
    </NextIntlClientProvider>,
  );
}

describe('Voice health page', () => {
  it('says "No calls yet" and "Plivo is not connected", with nothing in green', () => {
    const html = render(health({ check: 'not_connected', hasCalls: false }, { readTo: null, lastOkAt: null }));
    expect(html).toContain('No calls yet');
    expect(html).toContain('Plivo is not connected');
    expect(html).toContain('None received');
    expect(html).not.toContain('data-tone="green"');
    expect(html).not.toContain('emerald');
    expect(html).not.toContain('No problem found');
  });

  it('claims "No problem found" only while the records are up to date', () => {
    expect(render(health())).toContain('No problem found.');
    for (const check of ['late', 'error'] as const) {
      const html = render(health({ check }, { lastError: 'sign_in_failed', lastErrorAt: '2026-12-23T09:59:30.000Z' }));
      expect(html).not.toContain('No problem found.');
      expect(html).toContain('newer calls are not checked');
      expect(html).toContain('Plivo refused the sign-in');
      expect(html).not.toContain('emerald');
    }
  });

  it('shows the counts, the reply time and each kind of problem', () => {
    const kinds = ['not_confirmed', 'unseen', 'ambiguous', 'disagrees', 'duration_gap', 'busy', 'india_block', 'unknown'] as const;
    const html = render(health({ truncated: true, problems: kinds.map((kind) => problem({ kind })) },
      { week: { ...WINDOW, notConfirmed: 1234 }, reply: { calls: 7, p50Ms: 850, p95Ms: 2140 } }));
    expect(html).toContain('1,234');
    expect(html).toContain('0.9 s');
    expect(html).toContain('2.1 s');
    expect(html).toContain('not over all replies');
    expect(html.match(/data-testid="voice-problem-row"/g)).toHaveLength(8);
    expect(html).toContain(`href="/platform/tenants/${ACCOUNT}"`);
    expect(html).toContain('Showing the newest 8 problems');
  });

  it('tells a missed call we should have had from a normal one', () => {
    const row = { kind: 'unseen', callId: null, callStatus: null, callUuid: 'abcd-1234', providerCode: 4000 } as const;
    const html = render(health({ problems: [problem({ ...row, answered: true, rowExpected: true }), problem({ ...row, callUuid: 'abcd-5678', answered: false, rowExpected: false })] }));
    expect(html).toContain('Answered, we should have it');
    expect(html).toContain('Not answered, normal');
    expect(html).toContain('No record');
  });

  it('gives each role its own part: support the checks, billing the price and the usage, a super admin both', () => {
    const usage = 'data-testid="voice-usage"', check = 'data-testid="voice-check"';
    const support = render(health()), billing = render(health(), 'billing'), all = render(health(), 'super_admin');
    expect([support.includes(check), support.includes(usage)]).toEqual([true, false]);
    expect([billing.includes(check), billing.includes(usage)]).toEqual([false, true]);
    expect([all.includes(check), all.includes(usage)]).toEqual([true, true]);
    expect(billing).not.toContain('platform-forbidden');
  });

  it('ca3-b: on the tab Lines support gets the lines, billing the rent price, a super admin both', () => {
    url.query = 'tab=lines';
    try {
      const page = (role: PlatformRole) => html(<PlatformRoleProvider role={role}><PlatformVoicePage /></PlatformRoleProvider>);
      const lines = 'data-testid="voice-lines"', texts = en.Platform.voice.lines;
      // The price's own card needs its data, which a server render does not fetch: its place is the loading card.
      expect([page('support').includes(lines), page('billing').includes(lines), page('super_admin').includes(lines)]).toEqual([true, false, true]);
      expect(page('support')).toContain(texts.intro);
      expect(page('billing')).toContain(texts.billingIntro);
      for (const role of ['support', 'billing', 'super_admin'] as const) expect(page(role)).not.toContain('data-testid="voice-check"');
    } finally { url.query = ''; }
  });

  it('ca3-d1: the tab Complaints is for support and super admins; billing neither sees it nor opens it by its address', () => {
    url.query = 'tab=complaints';
    try {
      const page = (role: PlatformRole) => html(<PlatformRoleProvider role={role}><PlatformVoicePage /></PlatformRoleProvider>);
      const { tabs, complaints } = en.Platform.voice;
      for (const role of ['support', 'super_admin'] as const) {
        for (const text of ['data-testid="voice-complaints"', complaints.intro, tabs.complaints]) expect(page(role)).toContain(text);
        expect(page(role)).not.toContain('data-testid="voice-usage"');
      }
      expect(page('billing')).not.toContain(tabs.complaints);
      expect(page('billing')).toContain('data-testid="voice-usage"');
    } finally { url.query = ''; }
  });

  it('ca3-f: the tab Pilot is for support and super admins; billing neither sees it nor opens it by its address', () => {
    url.query = 'tab=pilot';
    try {
      const page = (role: PlatformRole) => html(<PlatformRoleProvider role={role}><PlatformVoicePage /></PlatformRoleProvider>);
      const { tabs, pilot } = en.Platform.voice;
      for (const role of ['support', 'super_admin'] as const) {
        for (const text of ['data-testid="voice-pilot"', pilot.intro, `>${tabs.pilot}</button>`]) expect(page(role)).toContain(text);
        for (const text of ['data-testid="voice-check"', 'data-testid="voice-usage"', en.Platform.audited]) expect(page(role)).not.toContain(text);
      }
      for (const text of ['data-testid="voice-pilot"', `>${tabs.pilot}</button>`]) expect(page('billing')).not.toContain(text);
      expect(page('billing')).toContain('data-testid="voice-usage"');
    } finally { url.query = ''; }
  });
});

describe('Price (ca3-a)', () => {
  const price = (over: Partial<PlatformVoicePrice> = {}): PlatformVoicePrice => ({ id: 'p1', paise: 600, validFrom: '2026-12-01T00:00:00.000Z',
    createdByEmail: 'ops@example.test', createdAt: '2026-12-01T00:00:00.000Z', current: true, ...over });
  const view = (walletOn: boolean, prices: PlatformVoicePrice[]) => html(<PriceView data={{ walletOn, prices }} onTried={() => {}} />);

  it('says that calls are not charged while the switch is on without a price that counts, or off', () => {
    const later = price({ current: false, validFrom: '2099-01-01T00:00:00.000Z' });
    for (const prices of [[], [later]]) expect(view(true, prices)).toContain('The switch is on, but no price is set. Calls are not charged.');
    expect(view(false, [price()])).toContain('Calls are not charged.');
    const on = view(true, [price()]);
    expect(on).toContain('₹6.00 a minute, without GST');
    expect(on).not.toContain('not charged');
  });

  it('marks what counts now, what starts later and what was replaced, also for the same start', () => {
    const start = '2099-01-01T00:00:00.000Z';
    const page = view(true, [price({ id: 'n', current: false, validFrom: start }), price({ id: 'o', current: false, validFrom: start }), price(),
      price({ id: 'x', current: false, validFrom: '2026-11-01T00:00:00.000Z' })]);
    expect([...page.matchAll(/(Counts now|Not started|Replaced)</g)].map((m) => m[1])).toEqual(['Not started', 'Replaced', 'Counts now', 'Replaced']);
  });
});

it('the rent price names its own unit and says that it counts for every line (ca3-b)', () => {
  const page = html(<PriceView item="numberPrice" data={{ walletOn: true, prices: [{ id: 'n1', paise: 600, validFrom: '2026-12-01T00:00:00.000Z',
    createdByEmail: 'ops@example.test', createdAt: '2026-12-01T00:00:00.000Z', current: true }] }} onTried={() => {}} />);
  expect(page).toContain('A number costs ₹6.00 a month, without GST.');
  expect(page).toContain('applies to every line of every workspace from the given moment');
  expect(page).toContain('id="voice-number-price-amount"');
  expect(page).not.toContain('a minute');
  expect(html(<PriceView item="numberPrice" data={{ walletOn: false, prices: [] }} onTried={() => {}} />)).toContain('No rent is charged.');
});

describe('Usage (ca3-a)', () => {
  const day = (over: Partial<PlatformVoiceUsageDay> = {}): PlatformVoiceUsageDay => ({ day: '2026-12-20', calls: 0, otherCalls: 0, ourSeconds: 0, providerCalls: 0,
    providerSeconds: 0, providerMinutes: 0, chargeableCalls: 0, chargeableSeconds: 0, costPaise: 0, unpricedCalls: 0, notCharged: {}, chargedCalls: 0,
    chargedSeconds: 0, chargedPaise: 0, heardSeconds: 0, characters: 0, inputTokens: 0, outputTokens: 0, takenOver: 0, ...over });

  it('adds the days up, shows paise as rupees, counts the calls without a charge by reason and names what the numbers miss', () => {
    const page = html(<UsageView days={[day({ providerMinutes: 1200, costPaise: 605, notCharged: { missed: 2, wait: 1 }, takenOver: 1 }),
      day({ day: '2026-12-21', providerMinutes: 34, costPaise: 1, notCharged: { missed: 1, brand_new: 4 }, takenOver: 1 })]} />);
    const row = (group: string) => page.split(`data-testid="voice-usage-${group}-total"`)[1].split('</tr>')[0];
    expect(row('phone')).toContain('>1,234<');
    expect(row('charge')).toContain('>₹6.06<');
    const free = page.split('data-testid="voice-usage-not-charged"')[1];
    expect(free).toMatch(/Not answered<\/dt><dd[^>]*>3</);
    expect(free).toMatch(/Brand new<\/dt><dd[^>]*>4</);
    const gaps = page.split('data-testid="voice-usage-gaps"')[1];
    expect(gaps).toContain('2 such calls on these days');
    expect(gaps).toContain('Deleted and erased calls are missing');
    expect(gaps).toContain('kept for 30 days');
  });
});
