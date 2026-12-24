// The Send box's test case field (test-case-field.tsx): each state's English line, the alert role on the
// refusals, "Try again" and "Send without it" when the check is unavailable, and the helpers that decide
// the state before a check, the state of a refused send and whether Send waits.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '@app-messages';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { blocksSend, localStatus, refusalStatus, TestCaseField, type FieldStatus, type TestCaseControl } from './test-case-field';
import type { TestCaseCheckView } from './support-api';

const messages = { KhagaSupport: (en as Record<string, unknown>).KhagaSupport } as Record<string, unknown>;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
const tc = { id: 'CON-PPL-01', title: 'Table loads with columns, count and pager', module: { id: 'contacts', title: 'Contacts' } };
const render = (value: string, status: FieldStatus, result: TestCaseCheckView | null = null) => {
  const control: TestCaseControl = {
    value, status, result, blocks: blocksSend(value, status), sendId: null,
    change: () => undefined, blur: () => undefined, retry: () => undefined, clear: () => undefined, refuse: () => false,
  };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <TestCaseField control={control} tone="light" disabled={false} onSkip={() => undefined} />
    </NextIntlClientProvider>,
  );
};

describe('test case field', () => {
  it('empty: label, placeholder and the internal-only hint', () => {
    const html = render('', 'empty');
    expect(text(html)).toContain('Test case ID (optional)');
    expect(html).toContain('placeholder="e.g. CON-PPL-01"');
    expect(html).toContain('data-testid="khaga-test-case"');
    expect(text(html)).toContain('Internal testing only.');
    expect(html).not.toContain('role="alert"');
  });
  it('a wrong shape', () => {
    expect(text(render('CON-P', 'shape'))).toContain('A test case ID looks like CON-PPL-01.');
  });
  it('checking', () => {
    expect(text(render('CON-PPL-01', 'checking'))).toContain('Checking…');
  });
  it('valid: id, title and module', () => {
    expect(text(render('CON-PPL-01', 'ok', { status: 'ok', testCase: tc, pageModules: ['contacts'] })))
      .toContain('CON-PPL-01 · Table loads with columns, count and pager · Contacts');
  });
  it('unknown, as an alert', () => {
    const html = render('CON-XXX-99', 'unknown', { status: 'unknown' });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain('No test case has this ID. Check it in the Quality Hub.');
  });
  it('wrong module names both modules', () => {
    expect(text(render('CON-PPL-01', 'wrong_module', { status: 'wrong_module', testCase: tc, pageModules: ['inbox'] })))
      .toContain('CON-PPL-01 is a test case for Contacts, but this note is on Inbox.');
    expect(text(render('CON-PPL-01', 'wrong_module', { status: 'wrong_module', testCase: tc, pageModules: [] })))
      .toContain('no test case can be added on this page');
  });
  it('notes on different modules', () => {
    expect(text(render('CON-PPL-01', 'mixed', { status: 'mixed' })))
      .toContain('Your bug notes are on different modules. Send them separately to add a test case.');
  });
  it('cannot check: Try again and Send without it', () => {
    const html = render('CON-PPL-01', 'unavailable');
    expect(text(html)).toContain('Could not check the test case right now. Try again · Send without it');
    expect(html).toContain('data-testid="khaga-test-case-skip"');
  });
});

describe('helpers', () => {
  it('local status before a check', () => {
    expect(localStatus('')).toBe('empty');
    expect(localStatus('CON-PP')).toBe('shape');
    expect(localStatus('CON-PPL-01')).toBe('checking');
  });
  it('maps the send refusals', () => {
    expect(refusalStatus('test_case_unknown')).toBe('unknown');
    expect(refusalStatus('test_case_module')).toBe('wrong_module');
    expect(refusalStatus('test_case_mixed')).toBe('mixed');
    expect(refusalStatus('test_case_unavailable')).toBe('unavailable');
    expect(refusalStatus('invalid')).toBeNull();
  });
  it('Send waits for a checked id, and is free when the field is empty', () => {
    expect(blocksSend('', 'empty')).toBe(false);
    expect(blocksSend('CON-PPL-01', 'ok')).toBe(false);
    for (const s of ['shape', 'checking', 'unknown', 'wrong_module', 'mixed', 'unavailable', 'not_allowed'] as const) {
      expect(blocksSend('CON-PPL-01', s)).toBe(true);
    }
  });
});
