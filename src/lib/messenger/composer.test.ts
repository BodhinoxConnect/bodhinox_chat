// v2.3-f: what the composer sends to a Messenger chat and how a refused send reads.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import en from '../../../messages/en.json';
import { failedSendUpdate } from '@/components/inbox/message-thread';
import { messengerFailure, messengerSendFailure } from '@/lib/inbox/message-failure';
import { isExternalEcho } from '@/lib/inbox/optimistic-messages';
import { validateUpload } from '@/lib/storage/policy';
import type { Message } from '@/types';
import { MESSENGER_ACCEPT, messengerFile } from './composer';

/** Every code of errors.ts but those that no send answers with (`not_found` leaves the send route as a sentence). */
const NOT_SENDING = ['forbidden', 'not_found', 'state_mismatch', 'page_in_use', 'page_busy'];
const CODES = [...readFileSync('src/lib/messenger/errors.ts', 'utf8').matchAll(/^ {2}([a-z_]+): \d{3},/gm)].map((match) => match[1]).filter((code) => !NOT_SENDING.includes(code));

describe('files', () => {
  it('offers only types our own storage takes, each stored as the kind it is sent as', () => {
    for (const [kind, accept] of Object.entries(MESSENGER_ACCEPT)) for (const type of accept.split(',')) {
      expect(() => validateUpload('chat-media', type, 1000), type).not.toThrow();
      if (kind !== 'document') expect(type.startsWith(`${kind}/`), type).toBe(true);
    }
  });
  it('gives an iPhone recording the type name storage knows, and leaves every other file alone', () => {
    const recording = messengerFile(new File(['abc'], 'a.m4a', { type: 'audio/x-m4a' }));
    expect([recording.type, recording.name, recording.size]).toEqual(['audio/mp4', 'a.m4a', 3]);
    const photo = new File(['abc'], 'a.png', { type: 'image/png' });
    expect(messengerFile(photo)).toBe(photo);
  });
});

describe('a refused send', () => {
  it('has words for every code of the send route', () => {
    expect(Object.keys(en.Inbox.messenger.failure).sort()).toEqual([...CODES].sort());
    for (const code of CODES) expect(messengerSendFailure({ error: code }, 409), code).toBe(code);
  });
  it('reads the switched-off answer and our own limit, and leaves the rest to the general way', () => {
    expect(messengerSendFailure({ error: 'Not possible here', code: 'channel_not_supported' }, 409)).toBe('channel_not_supported');
    expect(messengerSendFailure({ error: 'Too many requests', retry_after_seconds: 3 }, 429)).toBe('rate_limited');
    expect(messengerSendFailure({ error: 'Conversation not found' }, 404)).toBeNull();
    expect(failedSendUpdate({}, 504, 'messenger')).toEqual({ status: 'failed', failure_reason: 'outcome_unclear' });
  });
  it('makes the bubble the stored message, unknown when nobody knows', () => {
    expect(failedSendUpdate({ error: 'media_refused', message_id: 'm9' }, 409, 'messenger'))
      .toEqual({ status: 'failed', id: 'm9', interactive_payload: { messenger: { failure: 'media_refused' } } });
    expect(failedSendUpdate({ error: 'messenger_window_closed' }, 409, 'messenger')).not.toHaveProperty('id');
    expect(failedSendUpdate({ error: 'delivery_uncertain', message_id: 'm9' }, 409, 'messenger')).toEqual({ status: 'unknown', id: 'm9' });
    // The other channels keep their way.
    expect(failedSendUpdate({ error: 'rate_limited' }, 429)).not.toHaveProperty('interactive_payload');
  });
  it('reads the stored reason, also one this page does not know yet', () => {
    const row = (failure?: string) => ({ interactive_payload: failure ? { messenger: { failure } } : null }) as unknown as Message;
    expect(messengerFailure(row('save_failed'))).toBe('save_failed');
    expect(messengerFailure(row('new_code'))).toBe('meta_error');
    expect(messengerFailure(row())).toBeNull();
  });
  it('knows Messenger\'s echo, so it never stands beside a bubble that is still sending', () => {
    const echo = { sender_type: 'agent', interactive_payload: { messenger: { external_echo: true } } } as unknown as Message;
    expect(isExternalEcho(echo)).toBe(true);
  });
});
