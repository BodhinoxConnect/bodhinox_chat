import { describe, expect, it } from 'vitest';
import {
  ALREADY_PAID_SKIP_CODE,
  FORM_COMPLETED_SKIP_CODE,
  finalRecipientMessage,
  FINAL_RECIPIENT_CODES,
  HELD_BUSINESS_DROPPED_CODE,
  HELD_TEMPLATE_DROPPED_CODE,
  MEDIA_LINK_SKIP_CODE,
  MISSING_VALUE_SKIP_CODE,
  RETRYABLE_RECIPIENT_FILTER,
  haltReasonForCode,
  priceRefusalMessage,
  templateUnavailable,
} from './send-refusal-codes';
import { haltReasonFor } from './send-refusals';
import { MetaApiError } from './meta-api';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';

describe('Meta send refusals', () => {
  it('halts the campaign for a spam limit, a payment problem or an unavailable template', () => {
    expect(haltReasonForCode(131048)).toBe('spam_limit');
    expect(haltReasonForCode(131042)).toBe('payment_issue');
    expect(haltReasonForCode(132015)).toBe('template_unavailable');
    expect(haltReasonForCode(132016)).toBe('template_unavailable');
    for (const code of [131049, 131026, 130429, 131056, 4, null, undefined]) expect(haltReasonForCode(code)).toBeNull();
    expect(haltReasonFor(new MetaApiError('spam', { code: 131048, httpStatus: 400 }))).toBe('spam_limit');
    // Only Meta's own answer halts; a network failure never does.
    expect(haltReasonFor(new Error('131048'))).toBeNull();
  });

  it('marks 131049 and 131026 final for the person, with a clear reason, and nothing else', () => {
    expect([...FINAL_RECIPIENT_CODES].filter((code) => code > 0).sort()).toEqual([131026, 131049]);
    expect(finalRecipientMessage(131049)).toMatch(/marketing message limit/);
    expect(finalRecipientMessage(131026)).toMatch(/cannot receive WhatsApp messages/);
    expect(finalRecipientMessage(131048)).toBeNull();
    expect(finalRecipientMessage(null)).toBeNull();
  });

  it("keeps Bodhinox's own skips out of Retry failed too (v3.1-a)", () => {
    expect([MISSING_VALUE_SKIP_CODE, MEDIA_LINK_SKIP_CODE, ALREADY_PAID_SKIP_CODE, FORM_COMPLETED_SKIP_CODE]).toEqual([-4701, -4702, -4703, -4705]);
    for (const code of [MISSING_VALUE_SKIP_CODE, MEDIA_LINK_SKIP_CODE, ALREADY_PAID_SKIP_CODE, FORM_COMPLETED_SKIP_CODE]) {
      expect(FINAL_RECIPIENT_CODES.has(code)).toBe(true);
      expect(RETRYABLE_RECIPIENT_FILTER).toContain(`error_code.neq.${code}`);
      expect(finalRecipientMessage(code)).toBeNull();
    }
  });

  it('keeps a dropped message of the whole business out of Retry failed, not one dropped for its template (backlog 70 b)', () => {
    expect([HELD_TEMPLATE_DROPPED_CODE, HELD_BUSINESS_DROPPED_CODE]).toEqual([-132015, -135000]);
    expect([-132015, -135000, 135000].map((code) => FINAL_RECIPIENT_CODES.has(code))).toEqual([false, true, false]);
    // Without a hold 135000 is a general error and never stops a campaign.
    expect(haltReasonForCode(135000)).toBeNull();
  });

  it("keeps the answers about a maximum price apart from Meta's own codes (backlog 95)", () => {
    // Meta's positive codes stay retryable and never halt here, so nothing changes while the switch is off.
    for (const code of [131061, 131062, 131065, 131066]) {
      expect(FINAL_RECIPIENT_CODES.has(code)).toBe(false);
      expect(haltReasonForCode(code)).toBeNull();
      expect(finalRecipientMessage(code)).toBeNull();
      expect(priceRefusalMessage(code)).toBeNull();
      expect(priceRefusalMessage(-code)).toContain(`(${code})`);
    }
    expect([-131061, -131062, -131065, -131066].map((code) => FINAL_RECIPIENT_CODES.has(code))).toEqual([false, false, true, true]);
    for (const code of [0, -4701, -131049]) expect(priceRefusalMessage(code)).toBeNull();
  });

  it('refuses paused, disabled and rejected templates, in any case', () => {
    for (const status of ['PAUSED', 'DISABLED', 'REJECTED', 'paused']) expect(templateUnavailable({ status })).toBe(true);
    for (const status of ['APPROVED', 'PENDING', 'IN_APPEAL', null]) expect(templateUnavailable({ status })).toBe(false);
    expect(templateUnavailable(null)).toBe(false);
  });

  it('has every pause reason and warning in all four languages', () => {
    for (const messages of [en, es, ko, pt]) {
      const detail = messages.Broadcasts.detail as unknown as Record<string, Record<string, string>>;
      for (const reason of ['spam_limit', 'payment_issue', 'template_unavailable', 'max_price']) expect(detail.pauseReason[reason]).toBeTruthy();
      expect(detail.recipientReason).toBeUndefined(); // v1.3-l: the failure catalogue explains the codes
      expect(messages.Broadcasts.wizard.scheduleSend.dailyLimitWarning).toMatch(/\{reach\}[^]*\{room\}[^]*\{limit\}/);
      expect((messages.whatsappNumbers.settings.metaIssue as Record<string, string>).PAYMENT_ISSUE).toBeTruthy();
    }
  });
});
