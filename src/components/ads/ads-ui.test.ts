import { describe, expect, it } from 'vitest';
import { statusTone } from './ads-ui';
import { setupSteps } from './ads-setup-checklist';
import { adReady, adSectionsValid } from './create-ad-dialog';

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
    expect(byKey(steps, 'connect')).toMatchObject({ done: false, blocked: false, href: '/ads?tab=setup' });
    expect(byKey(steps, 'adAccount').blocked).toBe(true);
    expect(byKey(steps, 'page').blocked).toBe(true);
    expect(byKey(steps, 'permissions')).toMatchObject({ done: false, blocked: true });
    expect(byKey(steps, 'manage').done).toBe(true);
  });
});

describe('create ad sections', () => {
  const valid = {
    account: 'act_1', name: 'Spring', budgetMinor: 50000, countries: ['IN'], ageMin: 18, ageMax: 65,
    startAt: new Date('2026-12-10T10:00:00Z'), end: '', endAt: null, bidCap: '', bidCapMinor: null,
    primaryText: 'Chat with us', kind: 'whatsapp' as const, linkUrl: '', leadFormId: '', format: 'image' as const,
    image: { hash: 'h', url: null, preview: 'blob:x' }, video: null, cards: [],
  };

  it('enables Create paused and Publish once goal, audience and ad are complete, without opening Review', () => {
    const sections = adSectionsValid(valid);
    expect(sections).toEqual([true, true, true, true]);
    expect(adReady(sections)).toBe(true);
  });

  it('keeps them disabled until each of the first three sections is valid', () => {
    expect(adReady(adSectionsValid({ ...valid, account: '' }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, pixelMissing: true }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, name: '  ' }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, budgetMinor: null }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, countries: [] }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, ageMin: 40, ageMax: 30 }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, primaryText: '' }))).toBe(false);
    expect(adReady(adSectionsValid({ ...valid, image: null }))).toBe(false);
  });

  it('checks the end date, bid cap, website link, lead form and carousel cards', () => {
    const tooSoon = new Date(valid.startAt.getTime() + 3_600_000);
    expect(adSectionsValid({ ...valid, end: 'x', endAt: tooSoon })[1]).toBe(false);
    expect(adSectionsValid({ ...valid, end: 'x', endAt: new Date(valid.startAt.getTime() + 2 * 86_400_000) })[1]).toBe(true);
    expect(adSectionsValid({ ...valid, bidCap: '900', bidCapMinor: 90000 })[1]).toBe(false);
    // A total budget needs an end, and at least one day when it runs at set times.
    const endAt = new Date(valid.startAt.getTime() + 2 * 86_400_000), runTimes = { days: [5], fromHour: 9, toHour: 18 };
    expect(adSectionsValid({ ...valid, total: true })[1]).toBe(false);
    expect(adSectionsValid({ ...valid, total: true, end: 'x', endAt, runTimes })[1]).toBe(true);
    expect(adSectionsValid({ ...valid, total: true, end: 'x', endAt, runTimes: { ...runTimes, days: [] } })[1]).toBe(false);
    // 10 to 12 December 2026 is Thursday to Saturday: a Tuesday is not in it.
    expect(adSectionsValid({ ...valid, total: true, end: 'x', endAt, runTimes: { ...runTimes, days: [2] } })[1]).toBe(false);
    expect(adSectionsValid({ ...valid, kind: 'website', linkUrl: 'http://example.com' })[2]).toBe(false);
    expect(adSectionsValid({ ...valid, kind: 'website', linkUrl: 'https://example.com' })[2]).toBe(true);
    expect(adSectionsValid({ ...valid, kind: 'lead_form' })[2]).toBe(false);
    const card = { image: valid.image, link: '' };
    expect(adSectionsValid({ ...valid, format: 'carousel', cards: [card] })[2]).toBe(false);
    expect(adSectionsValid({ ...valid, format: 'carousel', cards: [card, { ...card, link: 'ftp://x' }] })[2]).toBe(false);
    expect(adSectionsValid({ ...valid, format: 'carousel', cards: [card, card] })[2]).toBe(true);
    expect(adSectionsValid({ ...valid, format: 'video', video: { id: 'v' } })[2]).toBe(true);
    expect(adSectionsValid({ ...valid, format: 'video', video: { id: 'v' }, image: null })[2]).toBe(false);
  });
});
