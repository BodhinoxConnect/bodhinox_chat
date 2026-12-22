// v3.2-d: the switch, and the dispatch options that carry the lookup only while it is on.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async () => { throw new Error('connection reset by 10.0.0.1'); } }));

import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { webhookSourceEnabled } from './events';
import { conversationSources, EMPTY_WEBHOOK_SOURCE, messageWebhookSource, webhookSourceOptions } from './source';

afterEach(() => vi.unstubAllEnvs());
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

describe('webhookSourceOptions', () => {
  it('off: the call keeps exactly its own arguments', () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    const load = vi.fn();
    expect(webhookSourceOptions(load)).toEqual([]);
    expect(webhookSourceOptions(null, { channel: 'instagram' })).toStrictEqual([{ channel: 'instagram' }]);
    expect(load).not.toHaveBeenCalled();
  });
  it('on: carries the lookup without running it, and an empty source for a channel without one', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    const load = vi.fn(async () => source);
    expect(webhookSourceOptions(load)).toEqual([{ source: load }]);
    expect(load).not.toHaveBeenCalled();
    const [options] = webhookSourceOptions(null, { channel: 'webchat' });
    expect(options?.channel).toBe('webchat');
    expect(await options?.source?.()).toEqual({ ad_id: null, ad_name: null, product_id: null, chat_link_id: null });
    expect(Object.isFrozen(EMPTY_WEBHOOK_SOURCE)).toBe(true);
  });
});
