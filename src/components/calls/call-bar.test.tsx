import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import type { CallInfo, SessionView } from '@/lib/calls/call-controller';
import { CallBar, formatDuration, type CallBarProps } from './call-bar';

const info = (id: string, name: string | null): CallInfo => ({
  id, started_at: '2027-01-01T00:00:00.000Z', conversation_id: null, contact: { id: 'c', name, phone: '+91 ••••• 4321' }, number: { id: 'n', label: 'Sales' },
});
const session = (id: string, extra: Partial<SessionView> = {}): SessionView => ({
  id, call: info(id, 'Asha'), status: 'live', acceptedAt: 1_000, muted: false, held: false, quality: 'good', audioFailed: false, ...extra,
});
const noop = () => {};
const render = (props: Partial<CallBarProps>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ Calls: en.Calls }}>
    <CallBar sessions={[]} lost={[]} ending={[]} now={66_000} onEnd={noop} onMute={noop} onHold={noop} {...props} />
  </NextIntlClientProvider>,
);

describe('CallBar', () => {
  it('renders nothing without calls', () => {
    expect(render({})).toBe('');
  });

  it('shows the caller, a mm:ss timer and the controls with accessible names', () => {
    const html = render({ sessions: [session('a', { muted: true })] });
    expect(html).toContain('Asha');
    expect(html).toContain('01:05');
    expect(html).toContain('data-testid="call-mute" aria-pressed="true" aria-label="Unmute"');
    expect(html).toContain('aria-label="Hold"');
    expect(html).toContain('data-testid="call-end"');
    expect(formatDuration(3_725_000)).toBe('62:05');
  });

  it('shows Connecting before the call is live, and the quality chips', () => {
    expect(render({ sessions: [session('a', { status: 'connecting', acceptedAt: null })] })).toContain('Connecting');
    const html = render({ sessions: [session('a', { quality: 'weak', audioFailed: true })] });
    expect(html).toContain('data-testid="call-weak"');
    expect(html).toContain('Weak connection');
    expect(html).toContain('Audio could not connect');
  });

  it('shows a held call on a second row with Swap', () => {
    const html = render({ sessions: [session('a', { held: true }), session('b', { call: info('b', null) })] });
    expect(html).toContain('data-testid="call-bar-held"');
    expect(html).toContain('data-testid="call-swap"');
    expect(html).toContain('On hold');
  });

  it('shows the lost-call bar with End call, the masked number as given', () => {
    const html = render({ lost: [{ ...info('x', null), status: 'live', accepted_at: null }] });
    expect(html).toContain('This call is still open on WhatsApp but not in this tab');
    expect(html).toContain('End call');
    expect(html).toContain('+91 ••••• 4321');
  });
});

describe('a call we placed (v2.0-c)', () => {
  it('reads "Calling…" until it is answered', () => {
    const session = (direction?: 'outbound') => ({
      id: 'x', call: { ...info('x', null), direction }, status: 'connecting' as const, acceptedAt: null, muted: false, held: false, quality: 'good' as const, audioFailed: false,
    });
    expect(render({ sessions: [session('outbound')] })).toContain('Calling…');
    expect(render({ sessions: [session()] })).not.toContain('Calling…');
  });
});
