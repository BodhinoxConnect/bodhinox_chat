// v1.5-a: the text under a voice note in each state, and the polling behind it.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch: fetchMock }));

import type { TranscriptView } from '@/lib/ai/transcribe/repo';
import type { Message } from '@/types';
import en from '../../../../messages/en.json';
import { MessageBubble } from '../message-bubble';
import { VoiceTranscriptsProvider, type ThreadTranscripts } from './context';
import { fetchTranscripts, POLL_LIMIT_MS, POLL_MS, pollWhilePending, requestTranscript } from './use-thread-transcripts';
import { VoiceTranscript } from './voice-transcript';

const t = en.InboxTranscripts;
const row = (over: Partial<TranscriptView>): TranscriptView => ({ message_id: 'm', status: 'ready', text: 'Hello', language: 'en', error_code: null, ...over });
const render = (value: TranscriptView | null, over: Partial<ThreadTranscripts> | null = {}, child: React.ReactNode = <VoiceTranscript messageId="m" />) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <VoiceTranscriptsProvider value={over && { conversationId: 'c', byMessage: new Map(value ? [['m', value]] : []), canTranscribe: true, canTranslate: true, request: async () => null, ...over }}>
      {child}
    </VoiceTranscriptsProvider>
  </NextIntlClientProvider>);

describe('VoiceTranscript', () => {
  it('renders nothing while the switch is off, for a message on its way and for a member who cannot ask', () => {
    expect(render(row({}), null)).toBe('');
    expect(render(null, {}, <VoiceTranscript messageId="temp-1" />)).toBe('');
    expect(render(null, { canTranscribe: false })).toBe('');
  });

  it('offers Transcribe, then shows that it is being written out', () => {
    expect(render(null)).toContain(t.transcribe);
    const pending = render(row({ status: 'pending', text: null }));
    expect(pending).toContain(t.pending);
    expect(pending).toContain('role="status"');
    expect(pending).not.toContain('<button');
    expect(render(row({ status: 'empty', text: null }))).toContain(t.empty);
  });

  it('shows the text as text, folded when long', () => {
    const html = render(row({ text: '<img src=x onerror=alert(1)>' }));
    expect(html).toContain('&lt;img src=x');
    expect(html).toContain(t.translate);
    expect(html).not.toContain(t.showMore);
    const long = render(row({ text: 'word '.repeat(100) }), { canTranslate: false });
    expect(long).toContain(t.showMore);
    expect(long).toContain('line-clamp-6');
    expect(long).toContain('aria-expanded="false"');
    expect(long).not.toContain(`>${t.translate}<`);
  });

  it('says why it failed and offers another try only when one can help', () => {
    const failed = (error_code: string, over = {}) => render(row({ status: 'failed', text: null, error_code }), over);
    expect(failed('timeout')).toContain(t.reasons.timeout);
    expect(failed('timeout')).toContain(t.tryAgain);
    expect(failed('member_limit')).toContain(t.reasons.member_limit);
    expect(failed('member_limit')).toContain(t.tryAgain);
    expect(failed('too_long')).not.toContain(t.tryAgain);
    expect(failed('timeout', { canTranscribe: false })).not.toContain(t.tryAgain);
    expect(failed('something_new')).toContain(t.reasons.provider_error);
  });

  it("sits under a customer's voice note on both channels, never under ours", () => {
    const message = { id: 'm', conversation_id: 'c', sender_type: 'customer', content_type: 'audio', media_url: '/api/whatsapp/media/1', status: 'delivered', created_at: '2026-01-01T12:00:00Z' } as Message;
    const bubble = (over: Partial<Message>, props = {}) => render(row({}), {}, <MessageBubble message={{ ...message, ...over }} {...props} />);
    expect(bubble({})).toContain('data-voice-transcript="ready"');
    expect(bubble({ media_url: 'https://lookaside.fbsbx.com/a' }, { channel: 'instagram' })).toContain('data-voice-transcript="ready"');
    expect(bubble({ sender_type: 'agent' })).not.toContain('data-voice-transcript');
    expect(bubble({ content_type: 'video' })).not.toContain('data-voice-transcript');
  });
});

describe('requests', () => {
  it('reads a failed or malformed answer as nothing', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({})).mockRejectedValueOnce(new Error('offline'));
    for (let i = 0; i < 3; i++) expect(await fetchTranscripts('c')).toBeNull();
  });

  it('names why a request was refused', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 202 })).mockResolvedValueOnce(Response.json({ reason: 'limit' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ reason: 'not_available' }, { status: 409 })).mockResolvedValueOnce(new Response('x', { status: 500 }))
      .mockResolvedValueOnce(Response.json({ error: 'own limit', code: 'member_limit' }, { status: 402 }));
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push(await requestTranscript('m'));
    expect(answers).toEqual([null, 'limit', 'notAvailable', 'requestFailed', 'memberLimit']);
  });
});

describe('pollWhilePending', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('document', { visibilityState: 'visible' }); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('stops when nothing is pending, when told to and after two minutes', async () => {
    const read = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    pollWhilePending(read);
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(read).toHaveBeenCalledTimes(2);

    const stopped = vi.fn(async () => true);
    pollWhilePending(stopped)();
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(stopped).not.toHaveBeenCalled();

    const stuck = vi.fn(async () => true);
    pollWhilePending(stuck);
    await vi.advanceTimersByTimeAsync(POLL_LIMIT_MS * 2);
    expect(stuck).toHaveBeenCalledTimes(POLL_LIMIT_MS / POLL_MS);
  });

  it('asks nothing while the tab is hidden and goes on when it is back', async () => {
    const read = vi.fn(async () => false);
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    pollWhilePending(read);
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(read).not.toHaveBeenCalled();
    vi.stubGlobal('document', { visibilityState: 'visible' });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(read).toHaveBeenCalledOnce();
  });
});
