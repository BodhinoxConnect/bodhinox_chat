// A04 (229): what closing with a reason sends and when it asks. The window itself is in e2e/inbox-close-reasons.spec.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch, createAuthClient: () => ({}) }));

import type { CloseReason } from '@/lib/inbox/close-reasons-contract';
import { asksReason, closeResultOf, loadCloseReasons, PLAIN_CLOSING } from './close-reason-dialog';
import { closesOnServer, resolveWithFollowUps } from './resolve-api';

const reason = (id: string, over: Partial<CloseReason> = {}): CloseReason => ({ id, name: `Reason ${id}`, position: 0, archived: false, ...over });
const reply = (status: number, body: unknown) => authFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

beforeEach(() => authFetch.mockReset());

describe('when to ask', () => {
  it('always when a reason is required, otherwise only when it is wanted and there is one to choose', () => {
    expect(asksReason(null)).toBe(false);
    expect(asksReason({ mode: 'off', reasons: [reason('a')] })).toBe(false);
    expect(asksReason({ mode: 'ask', reasons: [reason('a')] })).toBe(true);
    expect(asksReason({ mode: 'ask', reasons: [] })).toBe(false);
    expect(asksReason({ mode: 'compulsory', reasons: [] })).toBe(true);
  });
  it('offers the reasons in use in the server\'s order and none that is archived; a failed read is an error', async () => {
    reply(200, { mode: 'ask', reasons: [reason('b'), reason('a', { position: 1 }), reason('c', { archived: true })] });
    expect((await loadCloseReasons()).reasons.map((one) => one.id)).toEqual(['b', 'a']);
    reply(500, {});
    await expect(loadCloseReasons()).rejects.toThrow();
  });
  it('knows the two refusals the window can answer', () => {
    expect(['close_reason_required', 'invalid_close_reason', 'not_found', undefined].map(closeResultOf))
      .toEqual(['close_reason_required', 'invalid_close_reason', 'failed', 'failed']);
  });
  it('without the feature the save runs once, with no reason and no request of its own', async () => {
    const save = vi.fn().mockResolvedValue('done');
    expect(await PLAIN_CLOSING.close({}, save)).toBe(true);
    expect(save.mock.calls).toEqual([[null]]);
    expect(await PLAIN_CLOSING.close({}, async () => 'close_reason_required')).toBe(false);
    expect(authFetch).not.toHaveBeenCalled();
  });
});

describe('closing on the server', () => {
  it('is used with a resolve switch or the closing reasons, else the plain save', () => {
    const features = { spam: false, whatsapp_block: false };
    expect([null, features, { ...features, resolve_actions: true as const }, { ...features, close_reasons: true as const }].map(closesOnServer)).toEqual([false, false, true, true]);
  });
  it('sends the reason only when there is one, and passes a refusal on', async () => {
    reply(200, { handed_back: true, assigned_agent_id: null, bot_paused: false });
    expect(await resolveWithFollowUps('c1')).toMatchObject({ ok: true, handedBack: true });
    expect(authFetch.mock.calls[0]).toEqual(['/api/conversations/c1/resolve', { method: 'POST' }]);
    reply(200, { handed_back: false });
    expect(await resolveWithFollowUps('c1', 'r1')).toMatchObject({ ok: true, handedBack: false });
    expect(JSON.parse(authFetch.mock.calls[1][1].body)).toEqual({ close_reason_id: 'r1' });
    reply(409, { code: 'close_reason_required' });
    expect(await resolveWithFollowUps('c1')).toEqual({ ok: false, result: 'close_reason_required' });
    reply(400, { code: 'invalid_close_reason' });
    expect(await resolveWithFollowUps('c1', 'gone')).toEqual({ ok: false, result: 'invalid_close_reason' });
    authFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await resolveWithFollowUps('c1')).toEqual({ ok: false, result: 'failed' });
  });
});
