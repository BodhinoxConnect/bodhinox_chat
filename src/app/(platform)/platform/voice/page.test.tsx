// Voice health page: what it says with no data, without Plivo, and with problems. Green only while Plivo's records
// are up to date; never a phone number.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

// A server render runs no effects, so the page's first state (its data) is given here instead of by the fetch.
const h = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    const given = h.data;
    h.data = undefined;
    return react.useState(given === undefined ? initial : given);
  };
  return { ...react, default: { ...react, useState }, useState };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../../messages/en.json';
import type { PlatformRole } from '@/lib/platform/permissions';
import type { PlatformVoiceHealth, PlatformVoiceProblemRow, PlatformVoiceWindow } from '@/types/platform';
import { PlatformRoleProvider } from '../../_components/platform-role';
import PlatformVoicePage from './page';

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
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>
      <PlatformRoleProvider role={role}><PlatformVoicePage /></PlatformRoleProvider>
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

  it('is refused for a role without the health permission', () => {
    const html = render(health(), 'billing');
    expect(html).toContain('data-testid="platform-forbidden"');
    expect(html).not.toContain('voice-check');
  });
});
