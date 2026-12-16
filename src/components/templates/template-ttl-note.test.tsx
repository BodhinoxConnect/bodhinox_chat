// The delivery time limit on screen: nothing while the switch is off, the duration in words when on, and marketing locked.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtlField } from './template-editor-dialog';
import { TemplateTtlNote } from './template-ttl-note';

const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);

afterEach(() => vi.unstubAllEnvs());

describe('TemplateTtlNote', () => {
  it('shows nothing with the switch off or with Meta\'s default', () => {
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', '');
    expect(render(<TemplateTtlNote seconds={600} />)).toBe('');
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', 'true');
    expect(render(<TemplateTtlNote seconds={null} />)).toBe('');
  });

  it('shows the duration in words in every language', () => {
    vi.stubEnv('NEXT_PUBLIC_TEMPLATE_TTL_ENABLED', 'true');
    expect(render(<TemplateTtlNote seconds={600} />)).toContain('after 10 minutes');
    expect(render(<TemplateTtlNote seconds={3600} />)).toContain('after 1 hour<');
    for (const [locale, text] of [['es', '30 días'], ['ko', '30일'], ['pt', '30 dias'], ['hi', '30 दिन']])
      expect(render(<TemplateTtlNote seconds={-1} />, locale)).toContain(text);
  });
});

describe('TtlField', () => {
  it('locks marketing on Meta\'s default and shows a value that is not a preset', () => {
    const marketing = render(<TtlField category="Marketing" value={null} onChange={() => undefined} />);
    expect(marketing).toContain('Meta default (30 days)');
    expect(marketing).toContain('disabled=""');
    const utility = render(<TtlField category="Utility" value={90} onChange={() => undefined} />);
    expect(utility).toContain('90 seconds');
    expect(utility).not.toContain('disabled=""');
  });
});
