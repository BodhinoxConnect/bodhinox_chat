import { describe, expect, it } from 'vitest';
import { createRejectedDefinitely, payMethodChoices, payRefusedDefinitely } from './send-payment-link-dialog';

describe('createRejectedDefinitely (R5)', () => {
  it('gets a new request id when nothing was created', () => {
    expect(createRejectedDefinitely(400)).toBe(true);
    expect(createRejectedDefinitely(404, 'target_not_found')).toBe(true);
  });

  it('gets a new request id when Razorpay definitely refused the create (row already failed)', () => {
    expect(createRejectedDefinitely(502, 'provider_rejected')).toBe(true);
    expect(createRejectedDefinitely(502, 'provider_auth')).toBe(true);
  });

  it('keeps the request id when the outcome is unknown, so a retry reconciles instead of creating', () => {
    expect(createRejectedDefinitely(502)).toBe(false);
    expect(createRejectedDefinitely(502, 'provider_unreachable')).toBe(false);
    expect(createRejectedDefinitely(500)).toBe(false);
    expect(createRejectedDefinitely(409, 'reference_conflict')).toBe(false);
    expect(createRejectedDefinitely(429)).toBe(false);
  });
});

describe('payMethodChoices (WhatsApp Pay)', () => {
  it('offers only the payment link when the UI flag is off, whatever the server says', () => {
    expect(payMethodChoices(false, null)).toEqual(['link']);
    expect(payMethodChoices(false, { pay_in_chat: true })).toEqual(['link']);
  });

  it('offers pay in chat first, then the link, when eligible', () => {
    expect(payMethodChoices(true, { pay_in_chat: true })).toEqual(['pay_in_chat', 'link']);
  });

  it('offers only the link when ineligible or the check failed', () => {
    expect(payMethodChoices(true, { pay_in_chat: false })).toEqual(['link']);
    expect(payMethodChoices(true, null)).toEqual(['link']);
  });

  it('rotates the request id only for a definite refusal', () => {
    expect(payRefusedDefinitely(409)).toBe(false);
    expect(payRefusedDefinitely(429)).toBe(false);
    expect(payRefusedDefinitely(500)).toBe(false);
    expect(payRefusedDefinitely(400)).toBe(true);
    expect(payRefusedDefinitely(404)).toBe(true);
  });
});
