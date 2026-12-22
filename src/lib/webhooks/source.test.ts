// v3.2-d: the switch, and `source` added as the last key only while it is on.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async () => { throw new Error('connection reset by 10.0.0.1'); } }));

import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { webhookSourceEnabled } from './events';
import { conversationSources, EMPTY_WEBHOOK_SOURCE, messageWebhookSource, withWebhookSource } from './source';

afterEach(() => vi.unstubAllEnvs());
const data = { conversation_id: 'c', contact_id: 'p' };
const source = { ad_id: '1', ad_name: 'Ad', product_id: 'SKU', chat_link_id: 'l' };

describe('webhookSourceEnabled', () => {
  it('is on for exactly "true", spaces aside', () => {
    const on = (value?: string) => webhookSourceEnabled({ WEBHOOK_SOURCE_ENABLED: value } as unknown as NodeJS.ProcessEnv);
    expect([on('true'), on(' true ')]).toEqual([true, true]);
    for (const value of [undefined, '', 'TRUE', '1', 'false']) expect(on(value)).toBe(false);
  });
});

describe('a failed read', () => {
  it('of a message releases the stage for a retry instead of leaving it unclear', async () => {
    const failed = messageWebhookSource({ accountId: 'a', conversationId: 'c', messageId: 'm', metaMessageId: 'w', linkText: null });
    await expect(failed).rejects.toBeInstanceOf(NotDispatchedError);
    await expect(failed).rejects.toThrow('Webhook source lookup failed');
  });
  it('of the public API is an error, never a partial answer; no ids is no read', async () => {
    await expect(conversationSources('a', ['c'])).rejects.toThrow();
    expect((await conversationSources('a', [])).size).toBe(0);
  });
});

describe('withWebhookSource', () => {
  it('off: the very same object, and nothing is read', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    const load = vi.fn();
    expect(await withWebhookSource(data, load)).toBe(data);
    expect(load).not.toHaveBeenCalled();
  });
  it('on: the source comes last, and is empty for a channel without one', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    expect(JSON.stringify(await withWebhookSource(data, async () => source)))
      .toBe('{"conversation_id":"c","contact_id":"p","source":{"ad_id":"1","ad_name":"Ad","product_id":"SKU","chat_link_id":"l"}}');
    expect(JSON.stringify(await withWebhookSource(data, null)))
      .toBe('{"conversation_id":"c","contact_id":"p","source":{"ad_id":null,"ad_name":null,"product_id":null,"chat_link_id":null}}');
    expect(data).not.toHaveProperty('source');
    expect(Object.isFrozen(EMPTY_WEBHOOK_SOURCE)).toBe(true);
  });
});
