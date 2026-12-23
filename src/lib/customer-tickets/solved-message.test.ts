import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decideSolvedNotice, runTicketSolvedMessage, ticketSolvedIntentKey, type SolvedNoticeFacts } from './solved-message';

const now = new Date('2027-01-02T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const HOUR = 3_600_000;
const ok: SolvedNoticeFacts = {
  switchOn: true, settingOn: true, ticketStatus: 'solved', chat: { channel: 'whatsapp' }, contact: { opted_out_at: null, blocked_at: null },
  workspaceBlocked: false, lastCustomerAt: ago(HOUR), now,
};

describe('decideSolvedNotice', () => {
  it('sends when every rule holds, up to the last minute of the window', () => {
    expect(decideSolvedNotice(ok)).toBeNull();
    expect(decideSolvedNotice({ ...ok, lastCustomerAt: ago(24 * HOUR - 60_000) })).toBeNull();
  });

  it.each<[string, Partial<SolvedNoticeFacts>]>([
    ['switch_off', { switchOn: false }],
    ['setting_off', { settingOn: false }],
    ['reopened', { ticketStatus: 'open' }],
    ['reopened', { ticketStatus: 'closed' }],
    ['no_chat', { chat: null }],
    ['channel', { chat: { channel: 'instagram' } }],
    ['channel', { chat: { channel: 'webchat' } }],
    ['contact', { contact: null }],
    ['blocked', { contact: { opted_out_at: '2027-01-01T00:00:00Z', blocked_at: null } }],
    ['blocked', { contact: { opted_out_at: null, blocked_at: '2027-01-01T00:00:00Z' } }],
    ['workspace', { workspaceBlocked: true }],
    ['window_closed', { lastCustomerAt: null }],
    ['window_closed', { lastCustomerAt: ago(24 * HOUR) }],
  ])('is %s for %j', (reason, change) => {
    expect(decideSolvedNotice({ ...ok, ...change })).toBe(reason);
  });

  it('names the first rule that fails', () => {
    expect(decideSolvedNotice({ ...ok, settingOn: false, chat: null, lastCustomerAt: null })).toBe('setting_off');
    expect(decideSolvedNotice({ ...ok, contact: { opted_out_at: 'x', blocked_at: null }, lastCustomerAt: null })).toBe('blocked');
  });
});

describe('runTicketSolvedMessage', () => {
  beforeEach(() => { vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true'); });
  it('refuses a payload without a notice id', async () => {
    for (const payload of [{}, { noticeId: 5 }, { noticeId: 'x' }]) await expect(runTicketSolvedMessage('a', payload)).rejects.toThrow('Invalid ticket solved message payload');
  });
  it('one key per ticket and change', () => {
    expect(ticketSolvedIntentKey('t', 'e')).toBe('ticket-solved:t:e');
  });
});
