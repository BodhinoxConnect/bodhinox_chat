import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import type { CallInfo } from '@/lib/calls/call-controller';
import { IncomingCallBanner, type IncomingCallBannerProps } from './incoming-call-banner';

const call = (contact: CallInfo['contact']): CallInfo => ({
  id: 'a', started_at: '2027-01-01T00:00:00.000Z', conversation_id: null, contact, number: { id: 'n', label: 'Sales line' },
});
const noop = () => {};
const render = (props: Partial<IncomingCallBannerProps>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ Calls: en.Calls }}>
    <IncomingCallBanner calls={[]} liveCount={0} busy={[]} error={null} webrtcSupported onAnswer={noop} onDecline={noop} onSilence={noop} onSend={noop} {...props} />
  </NextIntlClientProvider>,
);

describe('IncomingCallBanner', () => {
  it('renders nothing without a ringing call', () => {
    expect(render({})).toBe('');
  });

  it('shows the caller, the number and Answer / Decline / Silence with a ringtone', () => {
    const html = render({ calls: [call({ id: 'c', name: 'Asha Rao', phone: '+91 ••••• 4321' })] });
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-label="Incoming WhatsApp call"');
    expect(html).toContain('Asha Rao');
    expect(html).toContain('On Sales line');
    for (const id of ['call-answer', 'call-decline', 'call-silence', 'call-send-to']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain('src="/sounds/call-ring.wav"');
  });

  it('falls back to the masked number as given, then to Unknown caller', () => {
    expect(render({ calls: [call({ id: 'c', name: null, phone: '+91 ••••• 4321' })] })).toContain('+91 ••••• 4321');
    expect(render({ calls: [call(null)] })).toContain('Unknown caller');
  });

  it('during a live call reads Call waiting with Hold and answer; with two sessions no Answer', () => {
    const waiting = render({ calls: [call(null)], liveCount: 1 });
    expect(waiting).toContain('Call waiting');
    expect(waiting).toContain('Hold and answer');
    const full = render({ calls: [call(null)], liveCount: 2 });
    expect(full).not.toContain('data-testid="call-answer"');
    expect(full).toContain('data-testid="call-decline"');
  });

  it('shows the microphone message and the no-WebRTC hint', () => {
    expect(render({ calls: [call(null)], error: { id: 'a', key: 'micDenied' } })).toContain('Allow microphone access');
    const unsupported = render({ calls: [call(null)], webrtcSupported: false });
    expect(unsupported).toContain('This browser cannot answer calls');
    expect(unsupported).not.toContain('data-testid="call-answer"');
  });
});
