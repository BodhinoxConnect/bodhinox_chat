// ca3-a: the warning about the calling balance on the Calling agent page and in Settings, and which answers of the server hide it.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
import en from '../../../messages/en.json';
import { authFetch } from '@/lib/auth/client';
import { fetchWallet, WalletWarning } from './wallet-warning';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);

it('says low or used up, with the way to the balance only where it is asked for, and nothing otherwise', () => {
  expect(render(<WalletWarning level="low" link />)).toMatch(/role="status".*Your calling balance is low\..*href="\/settings\?tab=plan"/);
  const empty = render(<WalletWarning level="empty" />);
  expect(empty).toContain('Your calling balance is used up.');
  expect(empty).not.toContain('href');
  for (const level of ['ok', null] as const) expect(render(<WalletWarning level={level} link />)).toBe('');
});

it.each([[404, 'hidden'], [403, 'hidden'], [500, 'failed']])('an answer of %i is %s', async (status, result) => {
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json({}, { status }));
  expect(await fetchWallet()).toBe(result);
});

it('no answer at all is a failure, not a missing balance', async () => {
  vi.mocked(authFetch).mockRejectedValueOnce(new TypeError('offline'));
  expect(await fetchWallet()).toBe('failed');
});
