import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  FAILURE_ACTION_URLS,
  FAILURE_CODE_REASON,
  FAILURE_GROUPS,
  FAILURE_REASONS,
  failureReasonFor,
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

  it.each(['en', 'es', 'ko', 'pt'])('has every title, advice and label in %s', (lang) => {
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

  it('sends a template after the reply window closes', () => {
    expect(failureReasonFor(131047)).toEqual({ id: 'window_closed', group: 'window_closed', retry: 'after_customer_replies', action: 'send_template' });
  });

  it('covers every code the send-refusal module knows', () => {
    for (const code of [SPAM_LIMIT_CODE, PAYMENT_ISSUE_CODE, MARKETING_LIMIT_CODE, CANNOT_RECEIVE_CODE, ...TEMPLATE_UNAVAILABLE_CODES, ...TRANSIENT_REFUSAL_CODES])
      expect(FAILURE_CODE_REASON[code], `code ${code}`).toBeDefined();
    for (const code of [131048, 131042, 131049, 131026, 132015, 132016, 4, 80007, 130429, 131056])
      expect(FAILURE_CODE_REASON[code], `code ${code}`).toBeDefined();
  });

  it('links only to fixed https pages', () => {
    expect(Object.keys(FAILURE_ACTION_URLS).sort()).toEqual(['check_meta_status', 'open_meta_billing', 'open_whatsapp_manager']);
    for (const url of Object.values(FAILURE_ACTION_URLS)) expect(url).toMatch(/^https:\/\/[a-z.]+\/[\w\-/]*$/);
  });
});
