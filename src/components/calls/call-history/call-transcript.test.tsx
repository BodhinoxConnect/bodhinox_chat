// v2.0-e2: the text under a recorded call in each state, who sees it, and the polling behind it.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent' as string | null, fetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: h.role }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import type { CallListItem } from '@/lib/calls/call-list';
import type { CallTranscriptState } from '@/lib/calls/transcript-limits';
import en from '../../../../messages/en.json';
import { CallLine } from './call-line';
import { CallTranscript, loadTranscript, pollTranscript, requestTranscript, watchOnScreen } from './call-transcript';

const t = en.Calls.transcript;
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const recording = (transcript?: CallTranscriptState) => ({ status: 'ready' as const, duration_seconds: 60, partial: false, ...(transcript ? { transcript } : {}) });
const show = (over: Partial<CallTranscriptState>) => render(<CallTranscript call={{ id: 'c1', recording: recording({ status: 'ready', error: null, can_request: false, ...over }) }} />);

beforeEach(() => {
  h.role = 'agent';
  h.fetch.mockReset();
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('CallTranscript', () => {
  it('shows each state', () => {
    expect(show({ status: 'none', can_request: true })).toContain(t.transcribe);
    const pending = show({ status: 'pending' });
    expect(pending).toContain(t.pending);
    expect(pending).toContain('role="status"');
    expect(pending).not.toContain('<button');
    const ready = show({});
    expect(ready).toContain(t.show);
    expect(ready).toContain('aria-expanded="false"');
    const id = /aria-controls="([^"]+)"/.exec(ready)![1];
    expect(ready).toContain(`id="${id}"`);
    expect(show({ status: 'empty' })).toContain(t.empty);
  });

  it('says why it failed, and offers another try only when the server allows one', () => {
    for (const [error, key] of [['too_long', 'tooLong'], ['quota', 'quota'], ['member_limit', 'memberLimit'], ['media_missing', 'missing'], ['provider_error', 'other'], [null, 'other']] as const)
      expect(show({ status: 'failed', error })).toContain(t.reasons[key]);
    expect(show({ status: 'failed', error: 'quota', can_request: true })).toContain(t.tryAgain);
    expect(show({ status: 'failed', error: 'too_long' })).not.toContain(t.tryAgain);
  });

  it('shows nothing to viewers, with the switch off, or without a transcript', () => {
    for (const role of ['viewer', null]) { h.role = role; expect(show({})).toBe(''); }
    h.role = 'owner';
    for (const value of [null, undefined, recording(), { ...recording(), status: 'processing' as const }]) expect(render(<CallTranscript call={{ id: 'c1', recording: value }} />)).toBe('');
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED', '');
    expect(show({})).toBe('');
  });

  it('sits under the chat line, whose own markup does not change', () => {
    const call: CallListItem = {
      id: 'c1', direction: 'inbound', status: 'completed', started_at: '2027-01-01T10:00:00.000Z', accepted_at: null, ended_at: null, duration_seconds: 60,
      ring_seconds: null, returned: null, conversation_id: null, contact: null, number: { id: 'n', label: 'Line' }, answered_by: null,
    };
    const plain = render(<CallLine call={call} />);
    expect(render(<CallLine call={{ ...call, recording: recording() }} />)).toBe(plain);
    const line = render(<CallLine call={{ ...call, recording: recording({ status: 'ready', error: null, can_request: false }) }} />);
    expect(line.startsWith(plain)).toBe(true);
    expect(line).toContain(t.show);
  });
});

describe('requests', () => {
  const answer = (status: string, text: string | null = null) => Response.json({ status, error: null, can_request: false, text });

  it('reads the text only when asked to, and names the refusals', async () => {
    h.fetch.mockResolvedValueOnce(answer('ready', 'Hello'));
    expect((await loadTranscript('c1', true))?.text).toBe('Hello');
    expect(h.fetch.mock.calls[0][0]).toBe('/api/calls/c1/transcript');
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await loadTranscript('c1', false)).toBeNull();
    expect(h.fetch.mock.calls[1][0]).toBe('/api/calls/c1/transcript?state=1');
    for (const [response, problem] of [[answer('pending'), null], [Response.json({ code: 'limit' }, { status: 409 }), 'limit'],
      [Response.json({ error: 'own limit', code: 'member_limit' }, { status: 402 }), 'memberLimit'],
      [Response.json({ code: 'not_available' }, { status: 409 }), 'notAvailable'], [new Response('', { status: 403 }), 'requestFailed']] as const) {
      h.fetch.mockResolvedValueOnce(response);
      expect(await requestTranscript('c1')).toBe(problem);
    }
  });

  it('polls while it is pending and the tab is visible, less and less often, and stops when it is done', async () => {
    vi.useFakeTimers();
    const tab = { visibilityState: 'hidden' };
    vi.stubGlobal('document', tab);
    const seen: string[] = [];
    pollTranscript('c1', (a) => seen.push(a.status));
    await vi.advanceTimersByTimeAsync(660_000);
    expect(h.fetch).not.toHaveBeenCalled();
    tab.visibilityState = 'visible';
    h.fetch.mockResolvedValueOnce(answer('pending')).mockResolvedValueOnce(new Response(null, { status: 500 })).mockResolvedValueOnce(answer('ready'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual(['pending', 'ready']);
    expect(h.fetch).toHaveBeenCalledTimes(3);
    h.fetch.mockReset().mockImplementation(async () => answer('pending'));
    expect(vi.getTimerCount()).toBe(0);
    const stop = pollTranscript('c1', (a) => seen.push(a.status));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.fetch.mock.calls.length).toBeLessThanOrEqual(15);
    h.fetch.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.fetch).toHaveBeenCalledTimes(10);
    h.fetch.mockImplementation(async () => answer('failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.at(-1)).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it('waits a minute after a 429, and reads nothing for a row that is not on screen', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { visibilityState: 'visible' });
    h.fetch.mockImplementation(async () => new Response('{}', { status: 429 }));
    const stop = pollTranscript('c1', () => {});
    await vi.advanceTimersByTimeAsync(64_000);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);

    let report: (entries: { isIntersecting: boolean }[]) => void = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class { observe = vi.fn(); disconnect = disconnect; constructor(cb: typeof report) { report = cb; } });
    h.fetch.mockClear();
    const row = watchOnScreen({} as Element);
    const stopRow = pollTranscript('c1', () => {}, row.onScreen);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.fetch).not.toHaveBeenCalled();
    report([{ isIntersecting: true }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    stopRow();
    row.stop();
    expect(disconnect).toHaveBeenCalledOnce();
    vi.stubGlobal('IntersectionObserver', undefined);
    expect(watchOnScreen({} as Element).onScreen()).toBe(true);
  });
});
