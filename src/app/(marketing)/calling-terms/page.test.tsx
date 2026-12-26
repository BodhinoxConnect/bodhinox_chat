// ca3-d1: /calling-terms is 404 until the text of the AI calling terms is there, and no public page links to it.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const terms = vi.hoisted(() => ({ text: null as string | null }));
vi.mock('@/lib/voice/terms-text', () => ({ callingTermsText: () => terms.text }));
vi.mock('../markdown', async (original) => ({ ...await original<typeof import('../markdown')>(), readContent: (folder: string, name: string) => `${terms.text}\n\nFrom ${folder}/${name}.` }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); } }));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'en', getTranslations: async (ns: string) => (key: string) => `${ns}.${key}` }));

import { MarketingShell } from '../shell';
import CallingTermsPage, { generateMetadata } from './page';

beforeEach(() => { terms.text = null; });

it('is not found, and has no title, while there is no text', async () => {
  await expect(CallingTermsPage()).rejects.toThrow('NOT_FOUND');
  expect(generateMetadata()).toEqual({});
});

it('shows the text under its own title', async () => {
  terms.text = '# Invented terms';
  const html = renderToStaticMarkup(await CallingTermsPage());
  expect(html).toContain('>Invented terms</h');
  expect(html).toContain('From legal/calling-terms.');
  expect(generateMetadata()).toEqual({ title: 'Invented terms' });
});

it('is not in the header or footer of the public pages', async () => {
  const html = renderToStaticMarkup(await MarketingShell({ children: null }));
  expect(html).toContain('href="/terms"');
  expect(html).not.toContain('calling-terms');
});
