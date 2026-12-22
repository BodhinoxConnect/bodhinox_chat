import { describe, expect, it } from 'vitest';

import { FAILURE_ACTION_URLS, FAILURE_REASONS, failureReasonFor, type FailureReasonId } from '@/lib/whatsapp/failure-reasons';
import type { Message } from '@/types';
import { newTempMessageId } from './optimistic-messages';
import {
  canRetryFailedSend, claimSendAgain, FAILURE_ACTION_PATHS, failureActionFor, hasNewerCopy, isUnclearFailure, messageFailureReason, refusalText,
  sendAgainOnce, sendFailureFields, wasSentAgain,
} from './message-failure';

const REASONS = Object.values(FAILURE_REASONS);
const failed = (patch: Partial<Message> = {}): Message => ({
  id: 'm1', conversation_id: 'c1', sender_type: 'agent', content_type: 'text', content_text: 'Hi', status: 'failed',
  error_code: 130429, created_at: '2026-01-01T00:00:00Z', ...patch,
});

describe('sendFailureFields', () => {
  it('reads a definite Meta code, then our own refusal code', () => {
    expect(sendFailureFields({ code: 'meta_error', error: 'Meta API error: x', meta_code: 131047 }, 502)).toEqual({ error_code: 131047, error_title: 'Meta API error: x' });
    expect(sendFailureFields({ code: 'window_closed', error: 'x' }, 409)).toEqual({ failure_reason: 'window_closed' });
    expect(sendFailureFields({ error: 'instagram_window_closed', message: 'x' }, 409)).toEqual({ failure_reason: 'instagram_window_closed' });
  });
  it('treats a Meta error without a code, and a sent but unsaved message, as unclear', () => {
    expect(sendFailureFields({ code: 'meta_error', error: 'x' }, 502)).toEqual({ failure_reason: 'outcome_unclear' });
    expect(sendFailureFields({ code: 'db_error', error: 'x' }, 500)).toEqual({ failure_reason: 'outcome_unclear' });
  });
  it('treats a marketing template whose answer was lost (409) as unclear, never as not delivered', () => {
    expect(sendFailureFields({ code: 'send_uncertain', error: 'x' }, 409)).toEqual({ failure_reason: 'outcome_unclear' });
  });
  it.each([
    [500, { error: 'Internal server error' }], [504, {}], [502, null], [503, 'x'], [500, { error: 'x', code: 'constructor' }],
  ])('treats any other %i answer as unclear: %j', (status, body) => {
    expect(sendFailureFields(body, status)).toEqual({ failure_reason: 'outcome_unclear' });
  });
  it.each([
    [503, { code: 'internal', error: 'x' }], [500, { code: 'template_malformed', error: 'x' }],
    [503, { error: 'instagram_not_enabled', message: 'x' }],
    // Instagram's definite rejection carries no code.
    [502, { error: 'meta_error', message: 'x', message_id: 'm' }],
    // Every channel's "not this kind of message", and a rate limit: the route's own words stay.
    [409, { error: 'channel_not_supported', message: 'x' }], [409, { code: 'channel_not_supported', error: 'x' }], [429, { error: 'x' }],
  ])('keeps the words of a %i that was not sent: %j', (status, body) => {
    expect(sendFailureFields(body, status)).toEqual({ error_title: 'x' });
  });
  it.each([[null], [undefined], ['x'], [{}], [{ code: 'bad_request' }], [{ meta_code: '131047' }], [{ meta_code: 1.5 }], [{ code: 'constructor' }],
  ])('gives nothing for a 400 with %j', (body) => {
    expect(sendFailureFields(body, 400)).toEqual({});
  });
  it('shows those words only on a message refused just now, never in place of a catalogue reason', () => {
    const message = failed({ id: newTempMessageId(), error_code: undefined, error_title: 'Too many requests' });
    expect(refusalText(message, FAILURE_REASONS.no_code)).toBe('Too many requests');
    expect(refusalText(message, FAILURE_REASONS.unlisted_code)).toBeNull();
    expect(refusalText({ ...message, id: 'stored' }, FAILURE_REASONS.no_code)).toBeNull();
    expect(refusalText({ ...message, error_title: undefined }, FAILURE_REASONS.no_code)).toBeNull();
  });
});

describe('hasNewerCopy', () => {
  const original = failed();
  const copy = (patch: Partial<Message> = {}) => failed({ id: 'm2', status: 'delivered', error_code: undefined, created_at: '2026-01-01T00:05:00Z', ...patch });
  const has = (...others: Message[]) => hasNewerCopy(original, [original, ...others], 'whatsapp');
  it('finds the copy after a reload, a teammate\'s too, and an unclear one', () => {
    expect(has()).toBe(false);
    for (const status of ['sending', 'sent', 'delivered', 'read', 'unknown'] as Message['status'][]) expect(has(copy({ status }))).toBe(true);
    expect(has(copy({ sender_id: 'teammate', content_text: ' Hi ' }))).toBe(true);
    expect(has(copy({ status: 'failed', failure_reason: 'outcome_unclear' }))).toBe(true);
    expect(has(copy({ status: 'failed', failure_reason: 'connection_lost' }))).toBe(true);
  });
  it('ignores a copy that definitely failed, an older one, another text and the customer', () => {
    expect(has(copy({ status: 'failed', error_code: 130429 }))).toBe(false);
    expect(has(copy({ created_at: '2025-12-31T00:00:00Z' }))).toBe(false);
    expect(has(copy({ content_text: 'Hello' }))).toBe(false);
    expect(has(copy({ sender_type: 'customer' }))).toBe(false);
    // The failed copy then went out when it was sent again.
    expect(has(copy({ status: 'failed', error_code: 130429 }), copy({ id: 'm3', created_at: '2026-01-01T00:10:00Z' }))).toBe(true);
  });
});

describe('messageFailureReason', () => {
  it('is only for failed messages', () => {
    for (const status of ['sending', 'sent', 'delivered', 'read', 'unknown'] as Message['status'][])
      expect(messageFailureReason(failed({ status }), 'whatsapp')).toBeNull();
  });
  it('prefers our own reason, ignores an invalid one, and reads codes on WhatsApp only', () => {
    expect(messageFailureReason(failed({ failure_reason: 'plan_limit' }), 'whatsapp')?.id).toBe('plan_limit');
    expect(messageFailureReason(failed({ failure_reason: 'toString' as FailureReasonId }), 'whatsapp')?.id).toBe('throughput_limit');
    expect(messageFailureReason(failed({ error_code: undefined }), 'whatsapp')?.id).toBe('no_code');
    expect(messageFailureReason(failed({ error_code: 999999 }), 'whatsapp')?.id).toBe('unlisted_code');
    for (const channel of ['instagram', 'webchat'] as const) expect(messageFailureReason(failed(), channel)?.id).toBe('no_code');
  });
});

describe('canRetryFailedSend', () => {
  const can = (patch: Partial<Message>, channel: 'whatsapp' | 'instagram' | 'webchat' = 'whatsapp') => {
    const message = failed(patch);
    return canRetryFailedSend(message, failureReasonFor(message.error_code), channel);
  };
  it('is offered for definite, passing refusals of a team text', () => {
    for (const error_code of [130429, 131056, 4, 80007, 134101]) expect(can({ error_code }), String(error_code)).toBe(true);
    // These have their own next step, or no reason to pass.
    for (const error_code of [131047, 131042, 131000, 131026, 999999]) expect(can({ error_code }), String(error_code)).toBe(false);
  });
  it('is never offered for an unclear outcome or anything but a failed WhatsApp team text, whatever the reason', () => {
    for (const reason of REASONS) {
      const no = (patch: Partial<Message>, channel: 'whatsapp' | 'instagram' | 'webchat' = 'whatsapp') =>
        expect(canRetryFailedSend(failed(patch), reason, channel), reason.id).toBe(false);
      no({ status: 'unknown' });
      no({ status: 'sent' });
      no({ error_code: undefined });
      no({ error_code: null });
      no({ sender_type: 'bot' });
      no({ sender_type: 'customer' });
      for (const content_type of ['template', 'image', 'interactive', 'location'] as Message['content_type'][]) no({ content_type });
      no({ content_text: ' ' });
      no({ deleted_in_phone_app_at: '2026-01-01T00:00:00Z' });
      no({}, 'instagram');
      no({}, 'webchat');
      if (reason.group === 'unknown' || isUnclearFailure(reason) || reason.action || reason.retry === 'never') no({});
    }
    expect(isUnclearFailure(FAILURE_REASONS.outcome_unclear)).toBe(true);
    expect(isUnclearFailure(FAILURE_REASONS.connection_lost)).toBe(true);
  });
  it('sends once for two presses, with the same message, and never when it may not be offered', () => {
    const sent: Message[] = [];
    const retry = (message: Message) => void sent.push(message);
    const message = failed({ id: 'pressed', reply_to_message_id: 'quoted' });
    expect(sendAgainOnce(message, FAILURE_REASONS.throughput_limit, 'whatsapp', retry)).toBe(true);
    expect(sendAgainOnce(message, FAILURE_REASONS.throughput_limit, 'whatsapp', retry)).toBe(false);
    expect(sent).toEqual([message]);
    const unclear = failed({ id: 'unclear', error_code: undefined, failure_reason: 'outcome_unclear' });
    expect(sendAgainOnce(unclear, FAILURE_REASONS.outcome_unclear, 'whatsapp', retry)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(wasSentAgain('unclear')).toBe(false);
  });
  it('is claimed once per message', () => {
    expect(wasSentAgain('once')).toBe(false);
    expect(claimSendAgain('once')).toBe(true);
    expect(claimSendAgain('once')).toBe(false);
    expect(wasSentAgain('once')).toBe(true);
    expect(claimSendAgain('other')).toBe(true);
  });
});

describe('failureActionFor', () => {
  const all = { channel: 'whatsapp', canSendTemplate: true, canManage: true } as const;
  it('links only to the fixed constants', () => {
    for (const reason of REASONS) {
      const step = failureActionFor(reason, all);
      if (!step || step.kind === 'send_template') continue;
      expect(step.href).toBe((step.kind === 'external' ? FAILURE_ACTION_URLS : FAILURE_ACTION_PATHS)[step.action]);
    }
    expect(failureActionFor(FAILURE_REASONS.payment_method, all)).toEqual(
      { kind: 'external', action: 'open_meta_billing', href: 'https://business.facebook.com/latest/billing_hub/' });
  });
  it('offers a step only to someone who can take it', () => {
    expect(failureActionFor(FAILURE_REASONS.window_closed, all)).toEqual({ kind: 'send_template' });
    expect(failureActionFor(FAILURE_REASONS.window_closed, { ...all, canSendTemplate: false })).toBeNull();
    expect(failureActionFor(FAILURE_REASONS.window_closed, { ...all, channel: 'instagram' })).toBeNull();
    expect(failureActionFor(FAILURE_REASONS.number_disconnected, all)).toMatchObject({ kind: 'internal', href: '/settings?tab=whatsapp' });
    expect(failureActionFor(FAILURE_REASONS.number_disconnected, { ...all, canManage: false })).toBeNull();
    expect(failureActionFor(FAILURE_REASONS.outcome_unclear, all)).toBeNull();
    expect(failureActionFor(FAILURE_REASONS.throughput_limit, all)).toBeNull();
  });
});
