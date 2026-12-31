// Settings → AI usage → By team member (backlog 367).
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { authFetch } from '@/lib/auth/client';
import type { MemberLimitsView } from '@/lib/ai/member-limits';
import { AiMemberLimits, loadMemberLimits, MemberLimitRows } from './ai-member-limits';

const view = (over: Partial<MemberLimitsView> = {}): MemberLimitsView => ({
  default_limit: 200_000,
  members: [
    { user_id: 'u1', name: 'Asha', role: 'agent', used: 500_000, limit: 500_000 },
    { user_id: 'u2', name: 'Ravi', role: 'admin', used: 50_000, limit: null },
  ],
  ...over,
});
const wrap = (node: React.ReactNode, locale = 'en') => {
  const messages = JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8'));
  return renderToStaticMarkup(<NextIntlClientProvider locale={locale} timeZone="UTC" onError={(error) => { throw error; }}
    messages={{ AiUsage: messages.AiUsage, AiStudio: messages.AiStudio, UiKit: messages.UiKit }}>{node}</NextIntlClientProvider>);
};
const rows = (v: MemberLimitsView, editing: string | null = null, locale?: string) =>
  wrap(<MemberLimitRows view={v} editing={editing} busy={false} onEdit={() => {}} onSave={() => {}} />, locale);

describe('AI limits per team member', () => {
  beforeEach(() => { vi.mocked(authFetch).mockReset(); });

  it.each([404, 403])('shows nothing on %i (switch off, or not an admin)', async (status) => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({}, { status }));
    expect(await loadMemberLimits()).toBe('hidden');
    expect(wrap(<AiMemberLimits />)).toBe('');
  });

  it('tells a failure apart, and returns the view', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({}, { status: 500 }));
    expect(await loadMemberLimits()).toBe('failed');
    vi.mocked(authFetch).mockRejectedValueOnce(new Error('offline'));
    expect(await loadMemberLimits()).toBe('failed');
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json(view()));
    expect(await loadMemberLimits()).toEqual(view());
  });

  it("shows each member's use against their own limit or the one for everybody", () => {
    const html = rows(view());
    expect(html).toContain('500,000 of 500,000 AI tokens');
    expect(html).toContain('50,000 of 200,000 AI tokens');
    expect(html.match(/Limit reached/g)).toHaveLength(1);
    expect(html).toContain('aria-valuenow="25"');
    expect(html).not.toContain('<input');
  });

  it('shows use without a bar when there is no limit', () => {
    const html = rows(view({ default_limit: null, members: [{ user_id: 'u2', name: '', role: 'agent', used: 12, limit: null }] }));
    expect(html).toContain('12 AI tokens · no limit');
    expect(html).not.toContain('progressbar');
    expect(html).toContain('>u2<');
  });

  it('edits in the row, with a way back only where a limit is set', () => {
    const own = rows(view(), 'u1');
    expect(own.match(/<input/g)).toHaveLength(1);
    expect(own).toContain('value="500000"');
    expect(own).toContain('Use the limit for every member');
    expect(rows(view(), 'u2')).not.toContain('Use the limit for every member');
    expect(own.match(/aria-expanded="true"/g)).toHaveLength(1);
  });

  it.each(['es', 'ko', 'pt', 'hi'])('has every text in %s', (locale) => {
    expect(rows(view(), 'everyone', locale)).toContain('<form');
    const own = JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8')).AiUsage.members;
    expect(rows(view({ default_limit: null }), null, locale)).toContain(own.unlimited.replace('{used}', new Intl.NumberFormat(locale).format(50_000)));
  });
});
