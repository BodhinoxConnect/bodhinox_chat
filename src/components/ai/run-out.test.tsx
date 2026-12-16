import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { expect, it } from 'vitest';
import { RunOut } from './run-out';

it.each(['en', 'es', 'ko', 'pt', 'hi'])('shows the run-out date on both usage screens in %s, and nothing without one (v1.3-c)', (locale) => {
  const messages = JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8'));
  const t = createTranslator({ locale, messages, onError: (error) => { throw error; } }) as unknown as (key: string, values: { date: string }) => string;
  const render = (key: string, at: string | null) => renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={{}}><RunOut at={at} text={(date) => t(key, { date })} /></NextIntlClientProvider>);
  for (const key of ['AiUsage.creditsRunOut', 'AiUsage.tokensRunOut', 'AiStudio.budget.runsOut']) {
    expect(render(key, '2027-03-11T12:00:00.000Z')).toContain('11');
    expect(render(key, null)).toBe('');
  }
});
