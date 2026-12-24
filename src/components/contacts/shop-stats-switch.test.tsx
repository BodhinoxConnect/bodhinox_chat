// The People side panel shows the shop figures the full profile shows: the switch goes from the layout to the panel.
import { readFileSync } from 'node:fs';
import { useContext } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

vi.mock('next/navigation', () => ({ usePathname: () => '/contacts' }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));

import { ShopStatsSwitch } from './contact-shop-stats';
import { ContactsShell } from './contacts-shell';

const Probe = () => <i>{String(useContext(ShopStatsSwitch))}</i>;
const render = (shopStats?: boolean) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><ContactsShell shopStats={shopStats}><Probe /></ContactsShell></NextIntlClientProvider>);
it('gives the pages the switch, off unless the server says so', () => {
  expect(render(true)).toContain('<i>true</i>');
  expect(render(false)).toContain('<i>false</i>');
  expect(render()).toContain('<i>false</i>');
});
it('reaches the side panel', () => {
  const page = readFileSync('src/app/(dashboard)/contacts/page.tsx', 'utf8');
  expect(page).toContain('embedded shopStats={shopStats}');
  expect(page).toContain('useContext(ShopStatsSwitch)');
});
