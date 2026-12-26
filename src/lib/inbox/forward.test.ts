import { describe, expect, it, vi } from 'vitest';
import { forwardRefusal, runForward, sendableFile, storedObject } from './forward';

const stored = '/api/media/object?bucket=chat-media&key=account-a%2F1-photo.jpg';
const answer = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body });

describe('forwardRefusal', () => {
  it('allows text and stored files, and names why the rest is refused', () => {
    expect(forwardRefusal({ content_type: 'text', content_text: 'hi' })).toBeNull();
    expect(forwardRefusal({ content_type: 'text', content_text: ' ' })).toBe('unsupported');
    for (const content_type of ['image', 'video', 'audio', 'document'] as const) {
      expect(forwardRefusal({ content_type, media_url: stored })).toBeNull();
      expect(forwardRefusal({ content_type, media_url: '/api/whatsapp/media/123' })).toBe('file_not_stored');
      expect(forwardRefusal({ content_type, media_url: 'https://elsewhere.example/a.jpg' })).toBe('file_not_stored');
      expect(forwardRefusal({ content_type, media_url: null })).toBe('file_not_stored');
    }
    for (const content_type of ['template', 'interactive', 'location'] as const)
      expect(forwardRefusal({ content_type, content_text: 'x' })).toBe('unsupported');
    expect(forwardRefusal({ content_type: 'image', media_type: 'image/webp', media_url: stored })).toBe('unsupported');
    expect(forwardRefusal({ content_type: 'text', content_text: 'x', hidden_at: 'now' })).toBe('hidden');
    expect(forwardRefusal({ content_type: 'text', content_text: 'kept', deleted_by_customer_at: 'now' })).toBe('deleted');
  });
  it('never forwards contact cards, and a sticker only where stickers can go (A02)', () => {
    const cards = { content_type: 'interactive' as const, content_text: 'Asha', interactive_payload: { contacts: [{ name: 'Asha', phones: [] }] } };
    expect([forwardRefusal(cards), forwardRefusal(cards, true)]).toEqual(['unsupported', 'unsupported']);
    const sent = { content_type: 'image' as const, sender_type: 'agent', media_url: stored, interactive_payload: { sticker: true } };
    const received = { content_type: 'image' as const, sender_type: 'customer', media_url: stored, media_type: 'image/webp' };
    for (const sticker of [sent, received]) {
      expect([forwardRefusal(sticker), forwardRefusal(sticker, true)]).toEqual(['unsupported', null]);
      expect(forwardRefusal({ ...sticker, media_url: '/api/whatsapp/media/1' }, true)).toBe('file_not_stored');
    }
    // A WebP of ours that is not marked is a photo WhatsApp refuses.
    expect(forwardRefusal({ ...received, sender_type: 'agent' }, true)).toBe('unsupported');
  });
  it('reads only our own storage address', () => {
    expect(storedObject(stored)).toEqual({ bucket: 'chat-media', key: 'account-a/1-photo.jpg' });
    expect(storedObject('https://x.example/api/media/object?bucket=chat-media&key=a')).toBeNull();
    expect(sendableFile('audio', 'audio/ogg; codecs=opus')).toBe(true);
    expect(sendableFile('audio', 'audio/webm')).toBe(false);
  });
});

describe('runForward', () => {
  const states = (steps: { state: string }[]) => steps.map((step) => step.state);

  it('sends one at a time, chat by chat, each once', async () => {
    let busy = 0;
    const send = vi.fn(async () => {
      expect(++busy).toBe(1);
      await Promise.resolve();
      busy--;
      return answer(200);
    });
    const onChange = vi.fn();
    const steps = await runForward({ messageIds: ['1', '2', '1'], conversationIds: ['a', 'b'], send, onChange });
    expect(send.mock.calls.map(([body]: unknown[]) => body)).toEqual([
      { conversation_id: 'a', forward_message_id: '1' }, { conversation_id: 'a', forward_message_id: '2' },
      { conversation_id: 'b', forward_message_id: '1' }, { conversation_id: 'b', forward_message_id: '2' }]);
    expect(states(steps)).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect(states(onChange.mock.calls[0][0])).toEqual(['sending', 'waiting', 'waiting', 'waiting']);
  });

  it('never repeats a refused or unclear send, and goes on with the others', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(answer(409, { code: 'window_closed' }))
      .mockResolvedValueOnce(answer(502, { code: 'meta_error' }))
      .mockResolvedValueOnce(answer(502, { code: 'meta_error', meta_code: 131026 }))
      .mockResolvedValueOnce(answer(409, { code: 'send_uncertain' }))
      .mockResolvedValueOnce(answer(503, { code: 'internal' }))
      .mockResolvedValue(answer(200));
    const steps = await runForward({ messageIds: ['1', '2', '3', '4', '5', '6'], conversationIds: ['a'], send });
    expect(states(steps)).toEqual(['failed', 'unclear', 'failed', 'unclear', 'failed', 'sent']);
    expect(steps[0].code).toBe('window_closed');
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('stops when no further send can work, the connection drops, or it is cancelled', async () => {
    const limited = vi.fn().mockResolvedValue(answer(429));
    expect(states(await runForward({ messageIds: ['1', '2'], conversationIds: ['a'], send: limited }))).toEqual(['failed', 'not_sent']);
    const dropped = vi.fn().mockRejectedValue(new TypeError('network'));
    expect(states(await runForward({ messageIds: ['1', '2'], conversationIds: ['a'], send: dropped }))).toEqual(['unclear', 'not_sent']);
    const stop = new AbortController();
    const send = vi.fn(async () => { stop.abort(); return answer(200); });
    expect(states(await runForward({ messageIds: ['1', '2'], conversationIds: ['a'], send, signal: stop.signal }))).toEqual(['sent', 'not_sent']);
    for (const mock of [limited, dropped, send]) expect(mock).toHaveBeenCalledTimes(1);
  });

  it('takes 1 to 10 messages and 1 to 5 chats', async () => {
    const send = vi.fn();
    const ids = (n: number) => Array.from({ length: n }, (_, k) => String(k));
    for (const [m, c] of [[0, 1], [11, 1], [1, 0], [1, 6]])
      await expect(runForward({ messageIds: ids(m), conversationIds: ids(c), send })).rejects.toThrow(RangeError);
    expect(send).not.toHaveBeenCalled();
  });
});
