// KHAGA_SUPPORT_ENABLED is off unless set; KHAGA_SUPPORT_ACCOUNTS limits it to listed workspaces.
import { describe, expect, it } from 'vitest';
import { khagaSupportEnabled } from './enabled';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('khagaSupportEnabled', () => {
  it('is off by default and for anything but true/1/on', () => {
    expect(khagaSupportEnabled(A, {})).toBe(false);
    expect(khagaSupportEnabled(A, { KHAGA_SUPPORT_ENABLED: 'false' })).toBe(false);
    expect(khagaSupportEnabled(A, { KHAGA_SUPPORT_ENABLED: 'yes please' })).toBe(false);
    expect(khagaSupportEnabled(A, { KHAGA_SUPPORT_ENABLED: 'TRUE' })).toBe(true);
    expect(khagaSupportEnabled(A, { KHAGA_SUPPORT_ENABLED: '1' })).toBe(true);
  });

  it('limits to the allowlist when one is set', () => {
    const env = { KHAGA_SUPPORT_ENABLED: 'on', KHAGA_SUPPORT_ACCOUNTS: ` ${A.toUpperCase()} , ` };
    expect(khagaSupportEnabled(A, env)).toBe(true);
    expect(khagaSupportEnabled(B, env)).toBe(false);
    expect(khagaSupportEnabled(B, { KHAGA_SUPPORT_ENABLED: 'on', KHAGA_SUPPORT_ACCOUNTS: '' })).toBe(true);
  });
});
