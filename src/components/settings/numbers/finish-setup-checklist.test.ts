// Settings › WhatsApp: the finish-setup checklist for numbers connected through
// Embedded Signup reads each step's real state where we have it, shows unknown
// as a manual step, and goes away once every step is done.
import { describe, expect, it } from 'vitest';

import { setupSteps, showsSetupChecklist } from './finish-setup-checklist';
import { accountStatusKey } from './numbers-list';

const fresh = {
  payment_method_status: null,
  name_status: null,
  business_verification_status: null,
  setup: { approved_template: false, test_message_sent: false },
  removed: false,
};
const states = (n: Parameters<typeof setupSteps>[0]) => Object.fromEntries(setupSteps(n).map((s) => [s.key, s.state]));

describe('setupSteps', () => {
  it('reads unknown account status as a manual step', () => {
    expect(states(fresh)).toEqual({ payment: 'unknown', displayName: 'unknown', businessVerification: 'unknown', template: 'todo', testMessage: 'todo' });
  });

  it('follows Meta’s values', () => {
    expect(states({ ...fresh, payment_method_status: 'missing', name_status: 'PENDING_REVIEW', business_verification_status: 'PENDING_SUBMISSION' }))
      .toMatchObject({ payment: 'todo', displayName: 'pending', businessVerification: 'pending' });
    expect(states({ ...fresh, payment_method_status: 'added', name_status: 'DECLINED', business_verification_status: 'REJECTED' }))
      .toMatchObject({ payment: 'done', displayName: 'rejected', businessVerification: 'rejected' });
    expect(states({ ...fresh, name_status: 'AVAILABLE_WITHOUT_REVIEW', business_verification_status: 'NOT_VERIFIED' }))
      .toMatchObject({ displayName: 'done', businessVerification: 'todo' });
  });
});

describe('showsSetupChecklist', () => {
  const complete = {
    payment_method_status: 'added', name_status: 'APPROVED', business_verification_status: 'VERIFIED',
    setup: { approved_template: true, test_message_sent: true }, removed: false,
  };
  it('shows while a step is left, hides when all are done', () => {
    expect(showsSetupChecklist(fresh)).toBe(true);
    expect(showsSetupChecklist(complete)).toBe(false);
    expect(showsSetupChecklist({ ...complete, setup: { approved_template: true, test_message_sent: false } })).toBe(true);
  });
  it('never shows without server progress (manual numbers, dismissed) or for a removed number', () => {
    expect(showsSetupChecklist({ ...fresh, setup: null })).toBe(false);
    expect(showsSetupChecklist({ ...fresh, setup: undefined })).toBe(false);
    expect(showsSetupChecklist({ ...fresh, removed: true })).toBe(false);
  });
});

describe('accountStatusKey', () => {
  it('maps Meta enums to shown words', () => {
    expect(accountStatusKey('VERIFIED')).toBe('verified');
    expect(accountStatusKey('APPROVED')).toBe('approved');
    expect(accountStatusKey('PENDING_NEED_MORE_INFO')).toBe('pending');
    expect(accountStatusKey('NOT_VERIFIED')).toBe('notVerified');
    expect(accountStatusKey('REVOKED')).toBe('rejected');
    expect(accountStatusKey('SOMETHING_NEW')).toBe('unknown');
  });
});
