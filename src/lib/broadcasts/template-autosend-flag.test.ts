import { describe, expect, it } from 'vitest';
import { templateApprovalAutosendEnabled } from './template-autosend-flag';

describe('templateApprovalAutosendEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(templateApprovalAutosendEnabled({ TEMPLATE_APPROVAL_AUTOSEND_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'on'])
      expect(templateApprovalAutosendEnabled({ TEMPLATE_APPROVAL_AUTOSEND_ENABLED: value })).toBe(false);
  });
});
