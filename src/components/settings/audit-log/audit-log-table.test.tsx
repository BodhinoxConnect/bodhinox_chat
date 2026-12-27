// v1.4-o: a partly typed address filters nothing, so the field says so (Export is disabled by the same check).
import { readFileSync } from 'node:fs';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
import { auditWords, IpFilter } from './audit-log-table';

const html = (locale: string, value: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))} timeZone="UTC">
    <IpFilter value={value} onChange={() => {}} />
  </NextIntlClientProvider>);

// A06 (127)
it('names flow files in words', () => {
  expect(['flows.exported', 'flows.imported'].map(auditWords)).toEqual(['Flows exported', 'Flows imported']);
});

it.each(['en', 'es', 'ko', 'pt', 'hi', 'ar', 'fr', 'de', 'zh'])('marks an incomplete address with a hint in %s', (locale) => {
  const hint = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')).SettingsRedesign.audit.ipIncomplete as string;
  expect(html(locale, '203.0.11')).toContain('aria-invalid="true"');
  expect(html(locale, '203.0.11')).toContain(hint);
  for (const fine of ['', '203.0.113.9', '2001:db8::1']) {
    expect(html(locale, fine), fine).not.toContain('aria-invalid="true"');
    expect(html(locale, fine), fine).not.toContain(hint);
  }
});
