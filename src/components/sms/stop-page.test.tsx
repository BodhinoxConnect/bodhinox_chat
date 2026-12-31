// The page behind /u/<code>: the same for every code, nothing looked up, no search engines, one button.
import { NextIntlClientProvider } from 'next-intl';
import { createTranslator } from 'use-intl/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('next-intl/server', async () => {
  const en = (await import('../../../messages/en.json')).default;
  return { getTranslations: async (namespace: 'SmsStop') => createTranslator({ locale: 'en', messages: en, namespace }) };
});
const database = vi.hoisted(() => vi.fn(() => { throw new Error('the page asked the database'); }));
vi.mock('@/lib/db/prisma', () => ({ getPrisma: database, getWorkerPrisma: database, getAuthPrisma: database }));

import SmsStopPage, { generateMetadata } from '@/app/u/[code]/page';
import robots from '@/app/robots';
import en from '../../../messages/en.json';

const page = async (code: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Kolkata">{await SmsStopPage({ params: Promise.resolve({ code }) })}</NextIntlClientProvider>);

it('is the same page for a real, an unknown and a broken code, does not show the code, and asks nothing of the database', async () => {
  const html = await page('Ab3dE6gH9k');
  expect(await page('Zz9zZ9zZ9z')).toBe(html);
  expect(await page('<script>')).toBe(html);
  expect(html).not.toContain('Ab3dE6gH9k');
  expect(html).toContain(en.SmsStop.button);
  expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).not.toContain('<form');
  expect(database).not.toHaveBeenCalled();
});

it('is kept out of search engines and sends no address along', async () => {
  expect(await generateMetadata()).toMatchObject({ title: { absolute: en.SmsStop.title }, robots: { index: false, follow: false }, referrer: 'no-referrer' });
  expect([robots().rules].flat()[0].disallow).toContain('/u/');
});
