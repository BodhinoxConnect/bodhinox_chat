// Rendered to static markup like the repo's other component tests (no DOM here); the install events,
// the prompt and the dismissal are covered in install-state.test.ts, the real browser in e2e/pwa.spec.ts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ state: 'off' as string, path: '/inbox' }));
vi.mock('next/navigation', () => ({ usePathname: () => h.path }));
vi.mock('./install-state', () => ({
  useInstallState: () => h.state,
  PROMPT_CAPTURE_SCRIPT: '/*capture*/',
  useBannerDismissed: () => false,
  dismissBanner: vi.fn(), promptInstall: vi.fn(), watchInstall: vi.fn(),
}));

import en from '../../../messages/en.json';
import { BrowserNotificationsCard } from '@/components/settings/browser-notifications-card';
import { InstallAppRowView } from './install-app-row';
import type { InstallState } from './install-state';
import { IosInstallSteps } from './ios-install-sheet';
import { InstallBanner, PwaClient } from './pwa-client';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);
const STATES: InstallState[] = ['off', 'installed', 'promptable', 'ios', 'unavailable'];
const noop = () => undefined;

beforeEach(() => { h.state = 'off'; h.path = '/inbox'; });

describe('PwaClient', () => {
  it('renders nothing while the switch is off, whatever the browser can do', () => {
    h.state = 'promptable';
    expect(render(<PwaClient enabled={false} />)).toBe('');
  });

  it('offers to install while on', () => {
    h.state = 'promptable';
    const html = render(<PwaClient enabled />);
    expect(html).toContain('data-pwa=');
    expect(html).toContain('/*capture*/</script>');
    expect(html).toContain(en.Pwa.installTitle);
  });
});

describe('where the banner shows', () => {
  it.each([['/inbox', true], ['/whatsapp/inbox', true], ['/contacts', false], ['/settings', false]])('%s: %s', (path, shown) => {
    h.state = 'ios';
    h.path = path;
    expect(render(<PwaClient enabled />).includes('data-pwa-banner')).toBe(shown);
  });
});

describe('InstallBanner', () => {
  it('shows only where installing is possible and not dismissed', () => {
    const shown = STATES.filter((state) => render(<InstallBanner state={state} dismissed={false} onInstall={noop} onDismiss={noop} />) !== '');
    expect(shown).toEqual(['promptable', 'ios']);
    expect(render(<InstallBanner state="promptable" dismissed onInstall={noop} onDismiss={noop} />)).toBe('');
  });
});

describe('Settings row', () => {
  it('is absent when off or unavailable', () => {
    const shown = STATES.filter((state) => render(<InstallAppRowView state={state} onInstall={noop} />) !== '');
    expect(shown).toEqual(['installed', 'promptable', 'ios']);
    expect(render(<InstallAppRowView state="installed" onInstall={noop} />)).not.toContain('<button');
  });

  it('is on the notifications card even where notifications are unsupported', () => {
    expect(render(<BrowserNotificationsCard />)).not.toContain(en.Pwa.settingsTitle);
    h.state = 'ios';
    const html = render(<BrowserNotificationsCard />);
    expect(html).toContain(en.Settings.browserNotifications.unsupported.replaceAll("'", '&#x27;'));
    expect(html).toContain(en.Pwa.settingsTitle);
  });
});

it('the iPhone sheet has the three steps and the alert note', () => {
  const html = render(<IosInstallSteps />);
  expect(html.match(/<li/g)).toHaveLength(3);
  expect(html).toContain(en.Pwa.iosNote);
});
