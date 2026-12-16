import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { FIXABLE_KEY_CODES, TRANSIENT_KEY_CODES } from '@/lib/ai/workspace-key-alert';
import { AiKeyAlert } from './ai-key-alert';

const render = (locale: string, code: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} timeZone="UTC" messages={JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8'))}
    onError={(error) => { throw error; }}>
    <AiKeyAlert code={code} action={<button>Test</button>} />
  </NextIntlClientProvider>,
);

describe('AiKeyAlert (v1.3-c)', () => {
  it.each(['en', 'es', 'ko', 'pt', 'hi'])('says what to do for every recorded code in %s, beside the Test button', (locale) => {
    for (const code of [...FIXABLE_KEY_CODES, ...TRANSIENT_KEY_CODES]) {
      const html = render(locale, code);
      expect(html).toContain('data-testid="ai-key-alert"');
      expect(html).toContain('<button>Test</button>');
    }
  });

  it('groups address and outage codes, and treats an unknown code as an outage', () => {
    expect(render('en', 'blocked_url')).toBe(render('en', 'invalid_base_url'));
    expect(render('en', 'timeout')).toContain('did not answer, or answered with an error, several times today');
    expect(render('en', 'access_denied')).toBe(render('en', 'invalid_key'));
    expect(render('en', 'provider_unavailable')).toBe(render('en', 'provider_error'));
    expect(render('en', 'brand_new')).toBe(render('en', 'provider_error'));
  });
});
