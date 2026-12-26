import { describe, expect, it } from 'vitest';
import type { MessageTemplateStatus } from '@/types';
import { campaignSelectable } from './template-selectable';

const NOT_APPROVED: MessageTemplateStatus[] = [
  'DRAFT', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'PENDING_DELETION',
];

describe('campaignSelectable', () => {
  it('allows an approved standard template', () => {
    expect(campaignSelectable({ status: 'APPROVED', template_kind: 'standard' })).toBe(true);
    expect(campaignSelectable({ status: 'APPROVED' })).toBe(true);
  });

  it.each(NOT_APPROVED)('never allows a %s template', (status) => {
    expect(campaignSelectable({ status, template_kind: 'standard' })).toBe(false);
  });

  it('allows a template in review only with allowPending', () => {
    expect(campaignSelectable({ status: 'PENDING', template_kind: 'standard' }, { allowPending: true })).toBe(true);
    expect(campaignSelectable({ status: 'PENDING', template_kind: 'authentication' }, { allowPending: true })).toBe(false);
    for (const status of NOT_APPROVED.filter((s) => s !== 'PENDING'))
      expect(campaignSelectable({ status, template_kind: 'standard' }, { allowPending: true })).toBe(false);
  });

  it('allows approved product templates only while their switch is on, and never one in review', () => {
    for (const template_kind of ['product', 'product_list', 'catalog'] as const) {
      expect(campaignSelectable({ status: 'APPROVED', template_kind })).toBe(false);
      expect(campaignSelectable({ status: 'APPROVED', template_kind }, { products: true })).toBe(true);
      expect(campaignSelectable({ status: 'PENDING', template_kind }, { products: true, allowPending: true })).toBe(false);
    }
  });

  it('never allows a template without a status', () => {
    expect(campaignSelectable({ status: undefined, template_kind: 'standard' })).toBe(false);
  });

  it('refuses an approved authentication template (one-time codes are not for campaigns)', () => {
    expect(campaignSelectable({ status: 'APPROVED', template_kind: 'authentication' })).toBe(false);
  });
});
