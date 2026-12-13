// WABA-level webhook fields: limit tiers and number matching from Meta's payload shapes, the
// banner rules for an account review or alert, and processWebhook's routing (by entry.id) and
// recording of what no workspace or number takes.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveWaba: vi.fn(), resolvePhone: vi.fn(), record: vi.fn(), handle: vi.fn() }));
vi.mock('@/lib/repositories/routing', () => ({ resolveWhatsAppAccount: h.resolvePhone, resolveWabaAccount: h.resolveWaba, recordUnroutableWebhook: h.record }));
vi.mock('@/lib/whatsapp/waba-webhooks', async (original) => ({
  ...(await original<typeof import('./waba-webhooks')>()),
  handleWabaWebhookChange: h.handle,
}));

import { accountIssue } from './account-issue';
import { processWebhook } from './process-webhook';
import { isWabaWebhookField, limitTier, matchNumber, metaEnum } from './waba-webhooks';

const WABA = '102290129340398';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const TIME = 1748454394;

beforeEach(() => vi.resetAllMocks());

describe('payload parsing', () => {
  it('reads a limit as Meta TIER_* enum or per-day count', () => {
    expect(limitTier('TIER_UNLIMITED')).toBe('TIER_UNLIMITED');
    expect(limitTier('tier_2k')).toBe('TIER_2K');
    expect(limitTier(2000)).toBe('TIER_2K');
    expect(limitTier(-1)).toBe('TIER_UNLIMITED');
    expect(limitTier('TIER_NOT_SET')).toBeNull();
    expect(limitTier(1234)).toBeNull();
    expect(limitTier('2000 a day')).toBeNull();
  });

  it('keeps only Meta enum values', () => {
    expect(metaEnum('PIN_CHANGED')).toBe('PIN_CHANGED');
    expect(metaEnum('Your PIN is 123456')).toBeNull();
    expect(metaEnum(42)).toBeNull();
  });

  it('matches the number by its stored display phone only, never a guess', () => {
    const a = { id: 'a', display_phone_number: '15550783881', removed: false };
    const b = { id: 'b', display_phone_number: '15550000002', removed: false };
    const unknown = { id: 'u', display_phone_number: null, removed: false };
    const removed = { id: 'r', display_phone_number: '15550783881', removed: true };
    expect(matchNumber([a, b], '15550783881')).toBe(a);
    expect(matchNumber([a, b], '+1 555-078-3881')).toBe(a);
    expect(matchNumber([a, b], '15559999999')).toBeNull();
    expect(matchNumber([a, b], undefined)).toBeNull();
    // Not stored yet: the WABA may hold numbers that are not connected here.
    expect(matchNumber([unknown, removed], '15550783881')).toBeNull();
    expect(matchNumber([unknown], undefined)).toBeNull();
  });

  it('routes the dropped fields by WABA', () => {
    for (const field of ['phone_number_quality_update', 'phone_number_name_update', 'business_capability_update', 'account_review_update', 'account_alerts', 'security'])
      expect(isWabaWebhookField(field)).toBe(true);
    expect(isWabaWebhookField('messages')).toBe(false);
  });
});

describe('accountIssue for reviews and alerts', () => {
  const row = (event: string, detail: string) => ({ meta_account_event: event, meta_account_detail: detail,
    meta_account_event_at: new Date('2026-12-01T00:00:00Z'), meta_account_until: null, connected_at: new Date('2026-11-01T00:00:00Z') });
  const now = new Date('2026-12-02T00:00:00Z');
  it('shows a rejected review and an active warning or critical alert only', () => {
    expect(accountIssue(row('ACCOUNT_REVIEW_UPDATE', 'REJECTED'), now)).toMatchObject({ event: 'ACCOUNT_REVIEW_UPDATE', detail: 'REJECTED' });
    expect(accountIssue(row('ACCOUNT_REVIEW_UPDATE', 'APPROVED'), now)).toBeNull();
    expect(accountIssue(row('ACCOUNT_ALERT', 'WARNING, INCREASED_CAPABILITIES_ELIGIBILITY_DEFERRED'), now)).toMatchObject({ event: 'ACCOUNT_ALERT' });
    expect(accountIssue(row('ACCOUNT_ALERT', 'CRITICAL, OBA_REJECTED'), now)).not.toBeNull();
    expect(accountIssue(row('ACCOUNT_ALERT', 'NONE'), now)).toBeNull();
  });
});

describe('processWebhook routing for WABA-level fields', () => {
  const body = (field: string, value: unknown, entryId = WABA) =>
    ({ entry: [{ id: entryId, time: TIME, changes: [{ field, value }] }] }) as unknown as Parameters<typeof processWebhook>[0];

  it('hands a field to the workspace holding the WABA, by entry.id', async () => {
    h.resolveWaba.mockResolvedValue(ACCOUNT);
    h.handle.mockResolvedValue({ handled: true });
    const value = { display_phone_number: '15550783881', event: 'THROUGHPUT_UPGRADE', current_limit: 'TIER_UNLIMITED' };
    await processWebhook(body('phone_number_quality_update', value));
    expect(h.resolveWaba).toHaveBeenCalledWith(WABA);
    expect(h.resolvePhone).not.toHaveBeenCalled();
    expect(h.handle).toHaveBeenCalledWith(ACCOUNT, { field: 'phone_number_quality_update', value, wabaId: WABA, entryTime: TIME });
    expect(h.record).not.toHaveBeenCalled();
  });

  it('records what no workspace takes, with ids and the event name only', async () => {
    h.resolveWaba.mockResolvedValue(null);
    await processWebhook(body('security', { display_phone_number: '15550783881', event: 'PIN_RESET_REQUEST', requester: '61555822107539' }));
    expect(h.handle).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalledWith({ field: 'security', entryId: WABA, phoneNumberId: null, event: 'PIN_RESET_REQUEST', reason: 'no_workspace' });
  });

  it('records an event the workspace could not match or use', async () => {
    h.resolveWaba.mockResolvedValue(ACCOUNT);
    h.handle.mockResolvedValueOnce({ handled: false, reason: 'no_number', event: 'APPROVED' });
    h.handle.mockResolvedValueOnce({ handled: false, reason: 'unhandled', event: 'NEW_EVENT' });
    await processWebhook(body('phone_number_name_update', { display_phone_number: '15559999999', decision: 'APPROVED' }));
    await processWebhook(body('security', { event: 'NEW_EVENT' }));
    expect(h.record.mock.calls.map(([call]) => call)).toEqual([
      { field: 'phone_number_name_update', entryId: WABA, event: 'APPROVED', reason: 'no_number' },
      { field: 'security', entryId: WABA, event: 'NEW_EVENT', reason: 'unhandled' },
    ]);
  });

  it('records an unknown field with no phone number id instead of dropping it, and never throws on a malformed one', async () => {
    await processWebhook(body('some_future_field', { event: 'SOMETHING' }));
    await processWebhook(body('account_alerts', null, 'not-a-waba'));
    expect(h.resolveWaba).not.toHaveBeenCalled();
    expect(h.record.mock.calls.map(([call]) => call)).toEqual([
      { field: 'some_future_field', entryId: WABA, phoneNumberId: null, event: 'SOMETHING', reason: 'no_workspace' },
      { field: 'account_alerts', entryId: 'not-a-waba', phoneNumberId: null, event: null, reason: 'no_workspace' },
    ]);
  });
});
