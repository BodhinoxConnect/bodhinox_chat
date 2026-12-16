// KHAGA_SUPPORT_ENABLED is off unless set; KHAGA_SUPPORT_ACCOUNTS limits it to listed workspaces.
import { describe, expect, it } from 'vitest';
import { khagaSupportEnabled, testCasesEnabled } from './enabled';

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

describe('testCasesEnabled', () => {
  const on = { KHAGA_SUPPORT_ENABLED: 'true' };
  it('is off with an empty or missing list', () => {
    expect(testCasesEnabled(A, on)).toBe(false);
    expect(testCasesEnabled(A, { ...on, SUPPORT_TEST_CASE_ACCOUNTS: '' })).toBe(false);
    expect(testCasesEnabled(A, { ...on, SUPPORT_TEST_CASE_ACCOUNTS: ' , ' })).toBe(false);
  });
  it('is on only for listed workspaces', () => {
    const env = { ...on, SUPPORT_TEST_CASE_ACCOUNTS: ` ${A.toUpperCase()} ` };
    expect(testCasesEnabled(A, env)).toBe(true);
    expect(testCasesEnabled(B, env)).toBe(false);
  });
  it('needs Khaga Support on for the workspace too', () => {
    expect(testCasesEnabled(A, { SUPPORT_TEST_CASE_ACCOUNTS: A })).toBe(false);
    expect(testCasesEnabled(A, { ...on, KHAGA_SUPPORT_ACCOUNTS: B, SUPPORT_TEST_CASE_ACCOUNTS: A })).toBe(false);
  });
});
