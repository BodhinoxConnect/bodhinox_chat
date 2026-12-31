import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  FAILURE_ACTION_URLS,
  FAILURE_CODE_REASON,
  FAILURE_GROUPS,
  FAILURE_REASONS,
  failureReasonFor,
  OWN_REFUSAL_REASON,
  ownRefusalReasonFor,
  type FailureAction,
  type FailureRetry,
} from './failure-reasons';
import { CANNOT_RECEIVE_CODE, MARKETING_LIMIT_CODE, PAYMENT_ISSUE_CODE, SPAM_LIMIT_CODE, TEMPLATE_UNAVAILABLE_CODES, TRANSIENT_REFUSAL_CODES } from './send-refusal-codes';

const RETRIES: FailureRetry[] = ['now', 'later', 'after_customer_replies', 'never'];
const ACTIONS: FailureAction[] = ['send_template', 'open_meta_billing', 'open_whatsapp_manager', 'open_templates', 'reconnect_number', 'check_meta_status', 'review_on_campaign'];

describe('failure-reason catalogue', () => {
  it('maps every listed code to a known reason, group and retry', () => {
    for (const [code, id] of Object.entries(FAILURE_CODE_REASON)) {
      const reason = FAILURE_REASONS[id];
      expect(reason, `code ${code}`).toBeDefined();
      expect(reason.id).toBe(id);
      expect(FAILURE_GROUPS).toContain(reason.group);
      expect(RETRIES).toContain(reason.retry);
      if (reason.action) expect(ACTIONS).toContain(reason.action);
      expect(failureReasonFor(Number(code)).id).toBe(id);
    }
    for (const [id, reason] of Object.entries(FAILURE_REASONS)) expect(reason.id).toBe(id);
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has every title, advice and label in %s', (lang) => {
    const m = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages', `${lang}.json`), 'utf8')).FailureReasons;
    const filled = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
    for (const id of Object.keys(FAILURE_REASONS)) {
      expect(filled(m.reasons[id]?.title), `${lang} ${id}.title`).toBe(true);
      expect(filled(m.reasons[id]?.advice), `${lang} ${id}.advice`).toBe(true);
    }
    for (const g of FAILURE_GROUPS) expect(filled(m.groups[g]), `${lang} group ${g}`).toBe(true);
    for (const r of RETRIES) expect(filled(m.retry[r]), `${lang} retry ${r}`).toBe(true);
    for (const a of ACTIONS) expect(filled(m.actions[a]), `${lang} action ${a}`).toBe(true);
  });

  // These titles replace text the route already translated, so an English fallback would be a step back.
  it.each(['de', 'fr', 'zh', 'ar'])("translates the reasons for Bodhinox's own refusals in %s", (lang) => {
    const read = (l: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages', `${l}.json`), 'utf8')).FailureReasons.reasons;
    const own = read(lang);
    for (const id of new Set([...Object.values(OWN_REFUSAL_REASON), 'outcome_unclear', 'connection_lost', 'no_code'] as const))
      for (const part of ['title', 'advice']) {
        expect(own[id]?.[part]?.trim(), `${lang} ${id}.${part}`).toBeTruthy();
        expect(own[id][part]).not.toBe(read('en')[id][part]);
      }
  });

  it('resolves missing, unlisted, permission-range and uncertain codes', () => {
    expect(failureReasonFor(null).id).toBe('no_code');
    expect(failureReasonFor(undefined).id).toBe('no_code');
    expect(failureReasonFor(NaN).id).toBe('no_code');
    expect(failureReasonFor(1.5).id).toBe('no_code');
    expect(failureReasonFor(999999).id).toBe('unlisted_code');
    expect(failureReasonFor(200).id).toBe('permission');
    expect(failureReasonFor(299).id).toBe('permission');
    expect(failureReasonFor(131047, { uncertain: true }).id).toBe('outcome_unclear');
    expect(failureReasonFor(null, { uncertain: true }).id).toBe('outcome_unclear');
  });

  it('never suggests trying again when the reason is unknown or the outcome unclear', () => {
    for (const reason of Object.values(FAILURE_REASONS))
      if (reason.group === 'unknown') expect(reason.retry, reason.id).toBe('never');
    expect(FAILURE_REASONS.outcome_unclear.retry).toBe('never');
  });

  it.each([[2494100, 'account_maintenance'], [134101, 'template_syncing'], [134102, 'marketing_disabled'], [131055, 'invalid_request'],
    [134100, 'invalid_request'], [133000, 'number_not_registered'], [133006, 'number_not_registered']])('maps code %i to %s', (code, id) => {
    expect(failureReasonFor(code).id).toBe(id);
  });

  it("maps Bodhinox's own refusals, and nothing else", () => {
    for (const [code, id] of Object.entries(OWN_REFUSAL_REASON)) {
      expect(FAILURE_REASONS[id], code).toBeDefined();
      expect(ownRefusalReasonFor(code)).toBe(FAILURE_REASONS[id]);
    }
    // Also an Instagram and website-chat answer ("not this kind of message"): the route's own text explains it.
    for (const other of ['channel_not_supported', 'nope', '', 5, null, undefined, {}, '__proto__', 'constructor']) expect(ownRefusalReasonFor(other)).toBeNull();
    expect(ownRefusalReasonFor('window_closed')?.action).toBe('send_template');
    expect(ownRefusalReasonFor('workspace_manual_blocked')?.id).toBe('workspace_suspended');
    expect(ownRefusalReasonFor('limit_reached')?.id).toBe('plan_limit');
    expect(ownRefusalReasonFor('instagram_window_closed')).toEqual({ id: 'instagram_window_closed', group: 'window_closed', retry: 'after_customer_replies' });
  });

  it('sends a template after the reply window closes', () => {
    expect(failureReasonFor(131047)).toEqual({ id: 'window_closed', group: 'window_closed', retry: 'after_customer_replies', action: 'send_template' });
  });

  it('covers every code the send-refusal module knows', () => {
    for (const code of [SPAM_LIMIT_CODE, PAYMENT_ISSUE_CODE, MARKETING_LIMIT_CODE, CANNOT_RECEIVE_CODE, ...TEMPLATE_UNAVAILABLE_CODES, ...TRANSIENT_REFUSAL_CODES])
      expect(FAILURE_CODE_REASON[code], `code ${code}`).toBeDefined();
    for (const code of [131048, 131042, 131049, 131026, 132015, 132016, 4, 80007, 130429, 131056])
      expect(FAILURE_CODE_REASON[code], `code ${code}`).toBeDefined();
  });

  it("names Bodhinox's own campaign skips (v3.1-a)", () => {
    expect(failureReasonFor(-4701)).toEqual({ id: 'campaign_missing_value', group: 'our_side', retry: 'never' });
    expect(failureReasonFor(-4702)).toEqual({ id: 'campaign_media_link', group: 'media', retry: 'never' });
  });

  it("names Meta's answers about a maximum price, in every language (backlog 95)", () => {
    const ids = [-131061, -131062, -131065, -131066].map((code) => failureReasonFor(code));
    expect(ids.map((reason) => [reason.id, reason.retry])).toEqual([['campaign_price_route', 'later'], ['campaign_price_no_phone', 'later'],
      ['campaign_price_country', 'never'], ['campaign_price_not_delivered', 'never']]);
    // Rows from before the switch, and chat messages, keep their text.
    expect([131061, 131062, 131065, 131066].map((code) => failureReasonFor(code).id)).toEqual(['unlisted_code', 'unlisted_code', 'unlisted_code', 'marketing_not_delivered']);
    const files = fs.readdirSync(path.join(process.cwd(), 'messages')).filter((file) => file.endsWith('.json'));
    expect(files).toHaveLength(17);
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages', file), 'utf8'));
    const english = read('en.json');
    for (const file of files) {
      const m = read(file);
      const texts = [m.Broadcasts.detail.pauseReason.max_price, ...ids.flatMap(({ id }) => [m.FailureReasons.reasons[id].title, m.FailureReasons.reasons[id].advice])];
      for (const text of texts) expect(text, file).toMatch(/\S/);
      if (file !== 'en.json') expect(texts[0], file).not.toBe(english.Broadcasts.detail.pauseReason.max_price);
    }
  });

  it('names messages Meta held and then dropped, in every language (backlog 70 b)', () => {
    const ids = [-132015, -135000].map((code) => failureReasonFor(code));
    expect(ids.map((reason) => [reason.id, reason.retry])).toEqual([['campaign_held_template', 'later'], ['campaign_held_business', 'never']]);
    // Without a hold both codes keep their usual meaning.
    expect([132015, 135000].map((code) => failureReasonFor(code).id)).toEqual(['template_paused', 'invalid_request']);
    const dir = path.join(process.cwd(), 'messages');
    const texts = fs.readdirSync(dir).filter((file) => file.endsWith('.json')).map((file) => {
      const m = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      return [m.Broadcasts.detail.pauseReason.held_dropped, ...ids.flatMap(({ id }) => [m.FailureReasons.reasons[id].title, m.FailureReasons.reasons[id].advice])];
    });
    expect(texts).toHaveLength(17);
    for (const i of texts[0].keys()) expect(new Set(texts.map((list) => list[i])).size, `text ${i}`).toBe(17);
  });

  it('links only to fixed https pages', () => {
    expect(Object.keys(FAILURE_ACTION_URLS).sort()).toEqual(['check_meta_status', 'open_meta_billing', 'open_whatsapp_manager']);
    for (const url of Object.values(FAILURE_ACTION_URLS)) expect(url).toMatch(/^https:\/\/[a-z.]+\/[\w\-/]*$/);
  });
});
