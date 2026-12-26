import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const h = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(h.search) }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({}) }));
vi.mock('@/components/auth/google-sign-in', () => ({ GoogleSignIn: () => null }));
import LoginPage from './login/page';

it('says to go back to the app only after a link the app asked for verified the email', () => {
  const shown = (search: string) => {
    h.search = search;
    return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}><LoginPage /></NextIntlClientProvider>)
      .includes(messages.LoginPage.backToApp);
  };
  expect(shown('verified=1&next=%2Fdashboard%3Ffrom%3Dapp')).toBe(true);
  for (const search of ['', 'verified=1&next=%2Fdashboard', 'next=%2Fdashboard%3Ffrom%3Dapp', 'verified=1&next=%2F%2Fevil.test%3Ffrom%3Dapp'])
    expect(shown(search), search).toBe(false);
});
