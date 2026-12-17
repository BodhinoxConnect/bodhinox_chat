// Settings > Login & security: the addresses a workspace may be opened from (v1.4-s).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
import en from '../../../messages/en.json';
import { IpAllowlistForm, IpEntryRow, withEntry, type IpAllowlistAnswer } from './ip-allowlist-card';

const t = en.Settings.security.ipAllowlist;
const list = (over: Partial<IpAllowlistAnswer> = {}): IpAllowlistAnswer => ({
  enabled: true, applyToApiKeys: false, entries: [{ range: '203.0.113.0/24', label: 'Office' }],
  currentIp: '203.0.113.9', suggestedRange: '203.0.113.9/32', ...over,
});
const markup = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Settings: { security: { ipAllowlist: t } }, UiKit: en.UiKit }}>{node}</NextIntlClientProvider>);
const switches = (html: string) => html.match(/<[^>]*role="switch"[^>]*>/g) ?? [];

describe('allowed addresses card', () => {
  it('an owner sees the current address and can add, remove and save', () => {
    const html = markup(<IpAllowlistForm loaded={list()} canEdit />);
    for (const text of ['203.0.113.9', '203.0.113.0/24', 'Office', t.addCurrent, `>${t.save}<`, '1 of 50', 'Remove 203.0.113.0/24']) expect(html).toContain(text);
    expect(switches(html).map((tag) => tag.includes('aria-checked="true"'))).toEqual([true, false]);
  });
  it('an admin only reads it', () => {
    const html = markup(<IpAllowlistForm loaded={list()} canEdit={false} />);
    expect(html).toContain('203.0.113.0/24');
    for (const text of [t.addCurrent, `>${t.save}<`, 'Remove ', '<input type="text"']) expect(html).not.toContain(text);
    for (const tag of switches(html)) expect(tag).toContain('aria-disabled="true"');
  });
  it('offers no current address when it is unknown', () => {
    const html = markup(<IpAllowlistForm loaded={list({ currentIp: null, suggestedRange: null })} canEdit />);
    expect(html).toContain(t.currentIpUnknown);
    expect(html).not.toContain(t.addCurrent);
  });
  it('marks the entry the server refused', () => {
    const html = markup(<IpEntryRow entry={{ range: '999.1.1.1', label: '' }} error={t.invalidRange} />);
    expect(html).toMatch(/role="alert"[^>]*>This is not a valid IP address or range\./);
  });
  it('adds an address once, trimmed, up to the limit', () => {
    const { entries } = list();
    expect(withEntry(entries, { range: ' 198.51.100.7 ', label: ' Branch ' })).toEqual([...entries, { range: '198.51.100.7', label: 'Branch' }]);
    expect(withEntry(entries, { range: '203.0.113.0/24', label: '' })).toBe(entries);
    expect(withEntry(entries, { range: '  ', label: 'x' })).toBe(entries);
    const full = Array.from({ length: 50 }, (_, i) => ({ range: `198.51.100.${i}`, label: '' }));
    expect(withEntry(full, { range: '203.0.113.1', label: '' })).toBe(full);
  });
});
