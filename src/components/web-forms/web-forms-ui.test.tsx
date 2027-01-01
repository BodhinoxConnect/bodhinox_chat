import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
// The form's error is the only state that starts as null: `h.error` renders the form as it is after a failed save.
const h = vi.hoisted(() => ({ error: null as string | null }));
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const useState = (initial: unknown) => actual.useState(initial === null ? h.error : initial);
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: null }) }));

import { AnswerRetentionForm, parseRetentionDays } from './answer-retention';
import { FinishedCard, leaveSoon, LEAVE_AFTER_MS } from './public-web-form';
import { AfterSubmitFields, afterSubmitProblem, AnswerValue } from './web-form-builder';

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

describe('after submitting (backlog 189)', () => {
  const URL_AFTER = { type: 'url', url: 'https://example.com/next?a=1' } as const;
  const FILE_AFTER = { type: 'file', name: 'Price list.pdf', url: '/api/public/forms/abcdefghijkl/file?t=x.y' } as const;

  it('the thank-you card: the message alone as before, a link to the address, or a download with the file name', () => {
    const plain = render(<FinishedCard name="Signup" message="Thanks" />);
    expect(plain).toBe('<div class="w-full max-w-lg space-y-3 rounded-2xl border border-border bg-card p-8 text-center">'
      + `${plain.match(/<svg.*?<\/svg>/)![0]}<h1 tabindex="-1" aria-describedby="wf-finished" class="text-lg font-semibold text-foreground outline-none!">Signup</h1><p id="wf-finished" class="text-sm text-muted-foreground">Thanks</p></div>`);
    const address = render(<FinishedCard name="Signup" message="Thanks" after={URL_AFTER} />);
    expect(address).toMatch(/<a href="https:\/\/example\.com\/next\?a=1" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
    expect(address).toContain('WebForms.public.continue');
    expect(address).not.toContain('target=');
    const file = render(<FinishedCard name="Signup" message="Thanks" after={FILE_AFTER} />);
    expect(file).toContain('Price list.pdf');
    expect(file).toContain(`href="${FILE_AFTER.url}"`);
    expect(file).toContain('WebForms.public.download');
  });

  it('only an address opens by itself, after a moment, and not once the card is gone', () => {
    vi.useFakeTimers();
    try {
      const open = vi.fn();
      expect([leaveSoon(undefined, open), leaveSoon(FILE_AFTER, open)]).toEqual([undefined, undefined]);
      leaveSoon(URL_AFTER, open)!();
      vi.advanceTimersByTime(LEAVE_AFTER_MS);
      expect(open).not.toHaveBeenCalled();
      leaveSoon(URL_AFTER, open);
      vi.advanceTimersByTime(LEAVE_AFTER_MS);
      expect(open).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  const fields = (value: Parameters<typeof AfterSubmitFields>[0]['value'], readOnly = false, errors: string[] = [], saved = value) =>
    render(<AfterSubmitFields value={value} saved={saved} readOnly={readOnly} errors={errors} onChange={() => {}} />);

  it('the editor shows only the chosen part, ties an error to it, and says when the file is gone', () => {
    const message = fields({ type: 'message' });
    expect(message).not.toMatch(/afterUrlHint|afterFileHint/);
    const url = fields({ type: 'url', url: 'http://x.test' }, false, ['Bad']);
    expect(url).toMatch(/<input[^>]*id="wf-after-url"[^>]*/);
    expect(url).toContain('aria-invalid="true"');
    expect(url).toContain('aria-describedby="wf-after-hint wf-after-error"');
    expect(url).toMatch(/id="wf-after-error" role="alert"[^>]*>Bad</);
    const file = fields({ type: 'file', media_id: 'm', filename: 'a.pdf' });
    expect(file).toContain('a.pdf');
    expect(file).toContain('afterChangeFile');
    expect(file).not.toContain('afterFileGone');
    for (const media_id of ['m', null]) expect(fields({ type: 'file', media_id, filename: null })).toContain('afterFileGone');
    // Just switched to a file: nothing is chosen yet, and nothing is gone.
    const fresh = fields({ type: 'file', media_id: null, filename: null }, false, [], { type: 'message' });
    expect(fresh).toContain('afterChooseFile');
    expect(fresh).not.toContain('afterFileGone');
  });

  it('members only read it', () => {
    expect(fields({ type: 'file', media_id: 'm', filename: 'a.pdf' }, true)).not.toMatch(/afterChangeFile|afterChooseFile/);
    expect(fields({ type: 'url', url: 'https://example.com/' }, true)).toMatch(/<input[^>]*readOnly=""/i);
    expect(fields({ type: 'message' }, true)).toContain('disabled=""');
  });

  it('names a wrong address and a missing file', () => {
    expect([{ type: 'message' }, { type: 'url', url: 'https://example.com' }, { type: 'url', url: 'example.com' }, { type: 'file', media_id: null, filename: null },
      { type: 'file', media_id: 'm', filename: 'a.pdf' }].map((value) => afterSubmitProblem(value as Parameters<typeof afterSubmitProblem>[0])))
      .toEqual([null, null, 'afterUrlInvalid', 'afterFileMissing', null]);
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

  it('calls the number invalid only when it is, and ties the help and the error to the field', () => {
    const after = (error: string | null) => {
      h.error = error;
      try { return form('180', true); } finally { h.error = null; }
    };
    const input = (html: string) => html.match(/<input[^>]*>/)![0];
    const HELP = 'web-form-retention-help', ERROR = 'web-form-retention-error';
    expect(after(null)).toContain(`<p id="${HELP}"`);
    expect(input(after(null))).toContain(`aria-describedby="${HELP}"`);
    expect(input(after(null))).toContain('aria-invalid="false"');
    for (const [error, invalid] of [['retentionError', false], ['retentionInvalid', true]] as const) {
      const html = after(error);
      expect(input(html), error).toContain(`aria-invalid="${invalid}"`);
      expect(input(html)).toContain(`aria-describedby="${HELP} ${ERROR}"`);
      expect(html).toMatch(new RegExp(`<p id="${ERROR}" role="alert"[^>]*>WebForms.list.${error}<`));
    }
  });

  it('refuses days out of range', () => {
    expect(['', ' ', '29', '30.5', '731', 'x'].map(parseRetentionDays)).toEqual(Array(6).fill(null));
    expect(['30', '180', '730'].map(parseRetentionDays)).toEqual([30, 180, 730]);
  });
});
