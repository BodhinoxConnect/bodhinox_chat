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

  it('never allows a template without a status', () => {
    expect(campaignSelectable({ status: undefined, template_kind: 'standard' })).toBe(false);
  });

  it('refuses an approved authentication template (one-time codes are not for campaigns)', () => {
    expect(campaignSelectable({ status: 'APPROVED', template_kind: 'authentication' })).toBe(false);
  });
});
