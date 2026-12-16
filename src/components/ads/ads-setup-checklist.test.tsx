import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { AdsSetupChecklist, setupSteps, type AdsSetupChecklistProps } from './ads-setup-checklist';

const render = (props: AdsSetupChecklistProps) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <AdsSetupChecklist {...props} />
    </NextIntlClientProvider>,
  );

const off = setupSteps({ enabled: false, whatsappNumbers: 0, connected: false, adAccounts: 0, pageId: null, manageEnabled: false, missingScopes: [] });
const notConnected = setupSteps({ enabled: true, whatsappNumbers: 1, connected: false, adAccounts: 0, pageId: null, manageEnabled: true, missingScopes: [] });

describe('AdsSetupChecklist', () => {
  it('shows each step with its status, and buttons only for steps an admin can do now', () => {
    const html = render({ steps: notConnected, canFix: true, dismissible: false });
    expect(html).toContain('data-testid="ads-setup-connect" data-status="todo"');
    expect(html).toContain('data-testid="ads-setup-whatsapp" data-status="done"');
    expect(html).toContain('data-testid="ads-setup-adAccount" data-status="blocked"');
    expect(html).toContain('href="/settings?tab=ads"');
    expect(html).toContain('Ads.setup.steps.connect.action');
    expect(html).not.toContain('Ads.setup.steps.adAccount.action');
  });

  it('cannot be hidden while it is the whole page', () => {
    expect(render({ steps: off, canFix: true, dismissible: false })).not.toContain('Ads.setup.hide');
    expect(render({ steps: off, canFix: true })).toContain('Ads.setup.hide');
  });

  it('tells members who are not admins to ask one, with no links', () => {
    const html = render({ steps: notConnected, canFix: false, dismissible: false });
    expect(html).toContain('Ads.setup.askAdmin');
    expect(html).not.toContain('href=');
  });

  it('explains why ads are off on this deployment, and waits on it', () => {
    const html = render({ steps: off, canFix: true, dismissible: false, disabledReason: 'flag_off' });
    expect(html).toContain('Ads.setup.steps.enable.flag_off');
    expect(html).toContain('Ads.setup.waiting');
    expect(html).toContain('href="/settings?tab=whatsapp"');
  });

  it('hides itself in banner mode once every step is done', () => {
    const done = setupSteps({ enabled: true, whatsappNumbers: 1, connected: true, adAccounts: 1, pageId: 'p', manageEnabled: true, missingScopes: [] });
    expect(render({ steps: done, canFix: true })).toBe('');
  });
});
