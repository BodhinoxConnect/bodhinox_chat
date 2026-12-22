import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: null }) }));

import { AnswerRetentionForm, parseRetentionDays } from './answer-retention';
import { AnswerValue } from './web-form-builder';

const render = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    {node}
  </NextIntlClientProvider>,
);

describe('AnswerValue', () => {
  const MARK = 'WebForms.responses.differentValue<';
  const row = { answers: { full_name: 'Ana', mail: 'ana@x.test' }, conflict_fields: ['mail'] };

  it('marks only the answer that differs from the contact, outside the cut-off text', () => {
    const mail = render(<AnswerValue row={row} fieldId="mail" />);
    expect(mail).toContain('<div class="truncate">ana@x.test</div>');
    expect(mail).toContain(MARK);
    expect(mail).toContain('whitespace-normal');
    expect(mail).not.toContain('whitespace-nowrap');
    expect(render(<AnswerValue row={row} fieldId="full_name" />)).toBe('<div class="truncate">Ana</div>');
  });
});

describe('AnswerRetentionForm', () => {
  const form = (days: string, canManage: boolean) => render(<AnswerRetentionForm initialDays={days} canManage={canManage} />);

  it('lets admins change the days and shows everyone else a locked field with no Save', () => {
    const admin = form('180', true);
    expect(admin).toContain('value="180"');
    expect(admin).toContain('WebForms.list.retentionSave');
    expect(admin).not.toContain('disabled=""');
    const member = form('180', false);
    expect(member).toMatch(/<input[^>]*disabled=""/);
    expect(member).not.toContain('WebForms.list.retentionSave');
  });

  it('refuses days out of range', () => {
    expect(['', ' ', '29', '30.5', '731', 'x'].map(parseRetentionDays)).toEqual(Array(6).fill(null));
    expect(['30', '180', '730'].map(parseRetentionDays)).toEqual([30, 180, 730]);
  });
});
