import { describe, expect, it } from 'vitest';
import { statusTone } from './ads-ui';
import { setupSteps } from './ads-setup-checklist';

describe('statusTone', () => {
  it('groups Meta statuses into plain words', () => {
    expect(statusTone('ACTIVE')).toBe('active');
    expect(statusTone('ADSET_PAUSED')).toBe('paused');
    expect(statusTone('PENDING_REVIEW')).toBe('review');
    expect(statusTone('DISAPPROVED')).toBe('rejected');
    expect(statusTone('WITH_ISSUES')).toBe('issues');
    expect(statusTone('ARCHIVED')).toBe('ended');
    expect(statusTone('PENDING_BILLING_INFO')).toBe('billing');
    expect(statusTone('SOMETHING_NEW')).toBe('other');
    expect(statusTone(null)).toBe('other');
  });
});

describe('setupSteps', () => {
  const base = {
    enabled: true, whatsappNumbers: 1, connected: true, adAccounts: 1, pageId: 'p1', manageEnabled: true, missingScopes: [] as string[],
  };
  const byKey = (steps: ReturnType<typeof setupSteps>, key: string) => steps.find((s) => s.key === key)!;

  it('is all done for a fully set-up workspace', () => {
    const steps = setupSteps(base);
    expect(steps.map((s) => s.key)).toEqual(['enable', 'whatsapp', 'connect', 'adAccount', 'page', 'manage', 'permissions']);
    expect(steps.every((s) => s.done && !s.blocked)).toBe(true);
  });

  it('marks each missing piece, and permissions only count once ad creation is on', () => {
    const steps = setupSteps({ ...base, adAccounts: 0, pageId: null, missingScopes: ['ads_management'] });
    expect(steps.filter((s) => !s.done).map((s) => s.key)).toEqual(['adAccount', 'page', 'permissions']);
    const off = setupSteps({ ...base, manageEnabled: false });
    expect(byKey(off, 'permissions')).toMatchObject({ done: false, blocked: true });
    expect(byKey(off, 'manage').href).toBeNull();
    expect(byKey(setupSteps(base), 'enable').href).toBeNull();
  });

  it('asks for a WhatsApp number and links to its settings', () => {
    const step = byKey(setupSteps({ ...base, whatsappNumbers: 0 }), 'whatsapp');
    expect(step).toMatchObject({ done: false, blocked: false, href: '/settings?tab=whatsapp' });
  });

  it('blocks the Meta steps while ads are off on the deployment', () => {
    const steps = setupSteps({ ...base, enabled: false, connected: false, adAccounts: 0, pageId: null, manageEnabled: false });
    expect(byKey(steps, 'enable')).toMatchObject({ done: false, blocked: false });
    for (const key of ['connect', 'adAccount', 'page', 'manage', 'permissions']) {
      expect(byKey(steps, key), key).toMatchObject({ done: false, blocked: true });
    }
  });

  it('offers Connect Meta once ads are on, with the later steps waiting on it', () => {
    const steps = setupSteps({ ...base, connected: false, adAccounts: 0, pageId: null });
    expect(byKey(steps, 'connect')).toMatchObject({ done: false, blocked: false, href: '/settings?tab=ads' });
    expect(byKey(steps, 'adAccount').blocked).toBe(true);
    expect(byKey(steps, 'page').blocked).toBe(true);
    expect(byKey(steps, 'permissions')).toMatchObject({ done: false, blocked: true });
    expect(byKey(steps, 'manage').done).toBe(true);
  });
});
