import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCallPermissionStore } from './use-call-permission';

const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('call permission cache', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shares one request between everything that shows a chat', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => reply(200, { status: 'none' }));
    const store = createCallPermissionStore(fetcher);
    const seen = [vi.fn(), vi.fn(), vi.fn()];
    for (const listener of seen) store.subscribe('c1', listener);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const listener of seen) expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('c1')).toEqual({ status: 'none' });
    expect(store.get('c2')).toBeNull();
  });

  it('asks again every 20 seconds only while a request is pending and the chat is shown', async () => {
    vi.useFakeTimers();
    let status = 'pending';
    const fetcher = vi.fn(async () => reply(200, { status }));
    const store = createCallPermissionStore(fetcher);
    const close = store.subscribe('c1', () => {});
    await settle();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    status = 'granted';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    store.set('c1', { status: 'pending' } as never);
    close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('a 404 stops it until the chat is opened again; a failure keeps what was shown', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => reply(200, { status: 'none' }));
    const store = createCallPermissionStore(fetcher);
    const close = store.subscribe('c1', () => {});
    await settle();
    fetcher.mockResolvedValueOnce(reply(500));
    await store.load('c1');
    expect(store.get('c1')).toEqual({ status: 'none' });
    fetcher.mockResolvedValueOnce(reply(404));
    await store.load('c1');
    expect(store.get('c1')).toBeNull();
    await store.load('c1');
    expect(fetcher).toHaveBeenCalledTimes(3);
    close();
    store.subscribe('c1', () => {});
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});
