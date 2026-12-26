import React from 'react';
import { readFileSync, readdirSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
import type { MessageTemplate } from '@/types';
import { hasAdvice, latestMetaText, REASON_ADVICE, TemplateAdvice } from './template-help';
import { splitTemplateReason, type TemplateStatusEvent } from './template-timeline';

// What each state draws. Clicking through it is e2e/template-help.spec.ts.
const LOCALES = readdirSync('messages').map((file) => file.replace('.json', ''));
const catalogue = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const leaves = (value: unknown, at = ''): [string, string][] => (typeof value === 'string' ? [[at, value]]
  : Object.entries(value as Record<string, unknown>).flatMap(([key, v]) => leaves(v, at ? `${at}.${key}` : key)));
const template = (over: Partial<MessageTemplate>) =>
  ({ id: 'a', user_id: 'u', name: 'tpl', category: 'Marketing', language: 'en_US', body_text: 'Hi', created_at: '', status: 'REJECTED', ...over }) as MessageTemplate;
const render = (over: Partial<MessageTemplate>, canEdit = true) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={catalogue('en')} timeZone="Asia/Kolkata"><TemplateAdvice template={template(over)} canEdit={canEdit} /></NextIntlClientProvider>);
const event = (status: string, reason: string | null): TemplateStatusEvent =>
  ({ id: `${status}${reason}`, status, reason, quality_score: null, source: 'webhook', created_at: '2026-12-26T00:00:00Z' });

describe('help with a template Meta refused', () => {
  it.each(LOCALES)('has every text in %s, translated', (locale) => {
    const english = new Map(leaves(catalogue('en').Settings.templates.help));
    const own = new Map(leaves(catalogue(locale).Settings.templates.help));
    expect([...own.keys()].sort()).toEqual([...english.keys()].sort());
    for (const advice of Object.values(REASON_ADVICE))
      for (const part of ['what', 'fix']) expect(own.get(`reasons.${advice}.${part}`)).toBeTruthy();
    if (locale !== 'en') expect([...own].filter(([key, text]) => text === english.get(key))).toEqual([]);
    expect(own.get('results.changed')).toContain('{status}');
    expect(Object.keys(catalogue(locale).Api.templates.unpause).sort()).toEqual(['notConfigured', 'notPaused']);
  });

  it.each(['ABUSIVE_CONTENT', 'PROMOTIONAL', 'SCAM', 'INCORRECT_CATEGORY', 'TAG_CONTENT_MISMATCH', 'INVALID_FORMAT', 'CATEGORY_NOT_AVAILABLE'])(
    'explains %s, keeps the code and links to the appeal', (code) => {
      const html = render({ rejection_reason: code });
      const { what, fix } = catalogue('en').Settings.templates.help.reasons[REASON_ADVICE[code]];
      for (const text of [what, fix].map((s: string) => s.replaceAll("'", '&#x27;'))) expect(html).toContain(text);
      expect(html).toContain(`(${code})`);
      expect(html).toContain('Appeal in WhatsApp Manager');
      expect(html).toContain('rel="noopener noreferrer"');
    });

  it.each(['SOMETHING_NEW', 'constructor'])('shows the unknown code %s as it is', (code) => {
    const html = render({ rejection_reason: code });
    expect(html).toContain(code);
    expect(html).not.toContain('reasons.');
  });

  it('offers no appeal for an archived template, and no link to a member who cannot edit', () => {
    const html = render({ status: 'DISABLED', rejection_reason: 'ARCHIVED' });
    expect(html).toContain('within 28 days');
    expect(html).toContain('Open WhatsApp Manager');
    expect(html).not.toContain('Appeal');
    expect(render({ rejection_reason: 'SCAM' }, false)).not.toContain('href');
  });

  it('says that a template was deleted at Meta, without an appeal', () => {
    const html = render({ status: 'DISABLED', rejection_reason: 'DELETED' });
    expect(html).toContain('deleted at Meta');
    expect(html).not.toContain('Appeal');
  });

  it('shows the kept submit error when Meta gave no code, and the code when it did', () => {
    expect(render({ rejection_reason: undefined, submission_error: 'Body is too long' })).toContain('Body is too long');
    expect(render({ rejection_reason: 'SCAM', submission_error: 'Body is too long' })).not.toContain('Body is too long');
  });

  it('still offers the appeal when Meta refused a template without a code', () => {
    expect(render({ rejection_reason: undefined })).toContain('Appeal in WhatsApp Manager');
    expect(hasAdvice(template({}))).toBe(true);
    expect(hasAdvice(template({ status: 'PAUSED' }))).toBe(false);
  });

  it("finds Meta's text of the current rejection only", () => {
    expect(splitTemplateReason('INVALID_FORMAT\nWhy.\nHow.')).toEqual({ code: 'INVALID_FORMAT', fromMeta: 'Why.\nHow.' });
    expect(splitTemplateReason('INVALID_FORMAT')).toEqual({ code: 'INVALID_FORMAT', fromMeta: null });
    const old = event('REJECTED', 'INVALID_FORMAT\nOld.');
    expect(latestMetaText([event('REJECTED', 'INVALID_FORMAT'), old], 'INVALID_FORMAT')).toBe('Old.');
    expect(latestMetaText([event('REJECTED', 'SCAM'), event('PENDING', null), old], 'SCAM')).toBeNull();
    // Rejected again with another code, with or without a history line of its own.
    expect(latestMetaText([event('REJECTED', 'SCAM'), old], 'SCAM')).toBeNull();
    expect(latestMetaText([old], 'SCAM')).toBeNull();
    expect(latestMetaText([], '')).toBeNull();
    // A report the app does not know (locked) changed nothing about the rejection.
    expect(latestMetaText([event('REJECTED', 'LOCKED'), old], 'INVALID_FORMAT')).toBe('Old.');
  });
});
