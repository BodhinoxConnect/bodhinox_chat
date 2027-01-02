import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as MetaHook from '@/components/settings/use-meta-connection';
import type { MetaAdsStatus } from '@/components/settings/use-meta-connection';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';

const h = vi.hoisted(() => ({ meta: null as unknown }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/settings/use-meta-connection', async (original) => ({
  ...(await original<typeof MetaHook>()),
  useMetaConnection: () => h.meta,
}));
vi.mock('@/components/settings/meta-ad-accounts', () => ({ MetaAdAccounts: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import { AdsSetupPage, type AdsSetupPageProps } from './ads-setup-page';
import { setupSteps } from './ads-setup-checklist';

type Meta = ReturnType<typeof MetaHook.useMetaConnection>;

const missingScopes = { insights: [], leads: [], capi: [] };

const dto = (over: Partial<MetaAdConnectionDto>): MetaAdConnectionDto => ({
  id: 'c1', status: 'active', businessId: null, adAccountId: 'act_1', adAccountName: 'Asha Sweets Ads', adAccountCurrency: 'INR',
  pageId: 'p1', pageName: 'Asha Sweets', tokenExpiresAt: null, scopes: [], pageSubscribedAt: '2026-01-01T00:00:00.000Z',
  capiEnabled: false, capiDatasetId: null, capiWhatsappConfigId: null, capiAutoPurchase: false, capiAutoLead: false,
  capiDealEvents: false, insightsSyncedAt: null, leadsSyncedAt: null, lastErrorCode: null, connectedAt: null, ...over,
});
const pendingDto = dto({ status: 'pending', adAccountId: null, adAccountName: null, pageId: null, pageName: null });

function hook(connection: MetaAdConnectionDto | null, over: Partial<Meta> = {}, enabled = true) {
  const status: MetaAdsStatus = enabled
    ? { enabled: true, appId: 'app', loginConfigId: 'login', connection, missingScopes }
    : { enabled: false, reason: 'flag_off', connection: null, missingScopes };
  h.meta = {
    status, connection, logins: null as Meta['logins'], multi: false, changePage: vi.fn(), findPages: vi.fn(), pending: connection?.status === 'pending', load: vi.fn(), loadFailed: false, busy: false,
    connect: vi.fn(), reconnect: vi.fn(), choicesFailed: false, finish: vi.fn(), disconnect: vi.fn(), saveCapi: vi.fn(),
    choices: { adAccounts: [], pages: [] }, refreshChoices: vi.fn(),
    adAccountId: '', setAdAccountId: vi.fn(), pageId: '', setPageId: vi.fn(), ...over,
  } satisfies Meta;
}

const render = (props: Partial<AdsSetupPageProps> = {}, enabled = true) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <AdsSetupPage canFix numbers={['+91 90000 00000']} onChanged={() => {}}
        steps={setupSteps({ enabled, whatsappNumbers: 1, connected: false, adAccounts: 0, pageId: null, manageEnabled: true, missingScopes: [] })}
        {...props} />
    </NextIntlClientProvider>,
  );

/** The opening tag of the button that shows this label. */
const buttonTag = (html: string, label: string) => {
  const at = html.indexOf(`${label}</button>`);
  expect(at).toBeGreaterThan(-1);
  const from = html.lastIndexOf('<button', at);
  return html.slice(from, html.indexOf('>', from) + 1);
};

const CONNECT = 'Settings.metaAds.connect</button>';
const DISCONNECT = 'Settings.metaAds.disconnect</button>';
const FINISH = 'Settings.metaAds.finish</button>';

describe('AdsSetupPage', () => {
  beforeEach(() => hook(null));

  it('offers Connect to an admin when nothing is connected', () => {
    const html = render();
    expect(html).toContain(CONNECT);
    expect(html).not.toContain(DISCONNECT);
  });

  it.each([
    ['not connected', null],
    ['pending', pendingDto],
    ['active', dto({})],
  ])('gives a member who is not an admin no controls (%s)', (_, connection) => {
    hook(connection);
    const html = render({ canFix: false });
    expect(html).toContain('Ads.setup.askAdmin');
    for (const control of [CONNECT, DISCONNECT, FINISH, 'Ads.setup.page.refresh', 'href=']) expect(html).not.toContain(control);
  });

  it('says why ads are off on this deployment, with no Connect', () => {
    hook(null, {}, false);
    const html = render({ disabledReason: 'not_configured' }, false);
    expect(html).toContain('Ads.setup.steps.enable.not_configured');
    expect(html).not.toContain(CONNECT);
  });

  it('shows both choosers for a pending connection, with Finish off until both are chosen', () => {
    hook(pendingDto);
    const html = render();
    expect(html).toContain('id="ads-setup-account"');
    expect(html).toContain('id="ads-setup-page"');
    expect(html).toContain('Ads.setup.page.refresh');
    expect(buttonTag(html, 'Settings.metaAds.finish')).toContain(' disabled=""');

    hook(pendingDto, { adAccountId: 'act_1', pageId: 'p1' });
    expect(buttonTag(render(), 'Settings.metaAds.finish')).not.toContain(' disabled=""');
  });

  it('shows what an active connection uses, Disconnect, and create only when it can be done', () => {
    hook(dto({}));
    const html = render();
    expect(html).toContain('Asha Sweets Ads');
    expect(html).toContain('>Asha Sweets<');
    expect(html).toContain(DISCONNECT);
    expect(html).not.toContain(CONNECT);
    expect(html).not.toContain('Ads.createAd');
    expect(render({ onCreateAd: () => {} })).toContain('Ads.createAd</button>');
  });

  it('offers Reconnect, and no green ticks, once the Facebook access expired', () => {
    hook(dto({ status: 'token_invalid' }));
    const html = render();
    expect(html).toContain('Settings.metaAds.reconnect</button>');
    expect(html).toContain('Ads.setup.page.expired');
    expect(html).toMatch(/<span class="[^"]*text-foreground">Asha Sweets Ads</);
    expect(render({ canFix: false })).not.toContain('Settings.metaAds.reconnect');
  });

  it('with several logins names what each has and leaves the changes to the list', () => {
    const logins = [dto({}), dto({ id: 'c2', status: 'token_invalid', adAccountName: 'Asha Cafe Ads', pageName: 'Asha Cafe' })].map((l) => ({ ...l, missingScopes }));
    hook(logins[0], { logins, multi: true });
    const html = render();
    for (const name of ['>Asha Sweets Ads<', '>Asha Cafe Ads<', '>Asha Cafe<', 'Ads.setup.page.expired', 'data-testid="meta-logins"', 'Ads.setup.page.perAdHint']) expect(html).toContain(name);
    for (const gone of [DISCONNECT, CONNECT, 'Ads.setup.page.pageChange']) expect(html).not.toContain(gone);
  });
});
