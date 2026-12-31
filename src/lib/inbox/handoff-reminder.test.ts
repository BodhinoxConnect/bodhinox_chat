import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({ $transaction: h.transaction }),
  getPrisma: () => ({ $transaction: h.transaction }),
}));

import { alertHandoffUnassigned, HANDOFF_REMINDER_JOB, parseHandoffReminderPayload, runHandoffReminder } from './handoff-reminder';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const AT = '2026-12-15T10:00:00.123Z';

beforeEach(() => vi.clearAllMocks());

describe('parseHandoffReminderPayload', () => {
  it('accepts a valid payload', () => {
    expect(HANDOFF_REMINDER_JOB).toBe('inbox.handoff_reminder');
    expect(parseHandoffReminderPayload({ conversationId: CONVERSATION, handoffAt: AT, extra: 1 }))
      .toEqual({ conversationId: CONVERSATION, handoffAt: AT });
  });
  it.each([
    [{ conversationId: 'not-a-uuid', handoffAt: AT }],
    [{ conversationId: CONVERSATION }],
    [{ conversationId: CONVERSATION, handoffAt: '' }],
    [{ conversationId: CONVERSATION, handoffAt: `${AT}${' '.repeat(40)}` }],
    [{ conversationId: CONVERSATION, handoffAt: 'yesterday-ish' }],
    [{ conversationId: CONVERSATION, handoffAt: 1765792800123 }],
  ])('rejects %j', (payload) => {
    expect(() => parseHandoffReminderPayload(payload)).toThrow('Invalid handoff reminder job contract');
  });
});

describe('alertHandoffUnassigned', () => {
  it.each([
    [{ accountId: 'x', conversationId: CONVERSATION, contactId: CONTACT, handoffAt: AT }],
    [{ accountId: ACCOUNT, conversationId: 'x', contactId: CONTACT, handoffAt: AT }],
    [{ accountId: ACCOUNT, conversationId: CONVERSATION, contactId: 'x', handoffAt: AT }],
    [{ accountId: ACCOUNT, conversationId: CONVERSATION, contactId: CONTACT, handoffAt: 'never' }],
  ])('skips %j without touching the database', async (input) => {
    expect(await alertHandoffUnassigned(input)).toBe('skipped');
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('never throws: a database failure is logged with ids only and skipped', async () => {
    h.transaction.mockRejectedValueOnce(new Error('connection refused for Priya +919999999999'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await alertHandoffUnassigned({ accountId: ACCOUNT, conversationId: CONVERSATION, contactId: CONTACT, handoffAt: AT }))
      .toBe('skipped');
    expect(log).toHaveBeenCalledWith('[notifications] handoff alert failed', { conversationId: CONVERSATION });
    log.mockRestore();
    // The alert that waited for routing (A03) fails its job instead, which then runs again.
    h.transaction.mockRejectedValueOnce(new Error('connection refused'));
    await expect(runHandoffReminder(ACCOUNT, { conversationId: CONVERSATION, contactId: CONTACT, handoffAt: AT, alert: true })).rejects.toThrow('connection refused');
  });
});
