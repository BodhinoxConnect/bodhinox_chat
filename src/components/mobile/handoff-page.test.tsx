// The hand-off page as the server renders it: the panel, the ended text, and what is said for each refusal.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({ handoff: null as unknown, ads: true, signup: true, read: [] as unknown[], configured: true, settings: null as unknown }));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'en', getMessages: async () => (await import('../../../messages/en.json')).default }));
vi.mock('@/lib/mobile/handoff-integrations', () => ({
  integrationConfigured: () => h.configured, crmSettings: async () => h.settings, integrationName: () => 'The Service',
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'cookie' }) }) }));
vi.mock('@/lib/mobile/handoff', () => ({
  handoffCookieName: () => 'bnx_handoff_page',
  readHandoffPage: async (...args: unknown[]) => { h.read.push(args); return h.handoff; },
}));
vi.mock('@/lib/meta-ads/config', () => ({ metaAdsStatus: () => (h.ads ? { enabled: true, appId: '1', loginConfigId: '2' } : { enabled: false }) }));

vi.mock('@/lib/whatsapp/embedded-signup', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/embedded-signup')>()), embeddedSignupPublicConfig: () => ({ appId: '3', configId: '4' }),
}));
vi.mock('@/lib/whatsapp/embedded-signup-connect', () => ({ embeddedSignupConfigured: () => h.signup }));

import HandoffLayout from '@/app/m/handoff/layout';
import HandoffPage from '@/app/m/handoff/[code]/page';
import HandoffDonePage from '@/app/m/handoff/done/page';
import { HANDOFF_RESULTS } from '@/lib/mobile/config';

async function html(): Promise<string> {
  const page = await HandoffPage({ params: Promise.resolve({ code: 'the-code' }) });
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ MobileHandoff: en.MobileHandoff }}><HandoffLayout>{page}</HandoffLayout></NextIntlClientProvider>);
}
const ENDED = 'This link has ended.';

beforeEach(() => Object.assign(h, { handoff: { purpose: 'meta_ads', workspace: 'Asha Sweets', requestedBy: 'a***@example.com', csrf: null }, ads: true, signup: true, read: [] }));

describe('the hand-off page', () => {
  it('names us, the workspace and what is connected, with one button and no link', async () => {
    const out = await html();
    expect(h.read).toEqual([['the-code', 'cookie']]);
    for (const text of ['Bodhinox Connect', 'Connect Facebook ads', 'Asha Sweets', 'Requested by a***@example.com',
      'Continue only if you opened this page yourself from the app.', 'Continue with Facebook']) expect(out).toContain(text);
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).not.toMatch(/<a[\s>]|<nav|href=/);
  });

  it('says the link has ended for an unknown code, another purpose, and while ads are off', async () => {
    h.handoff = null;
    expect(await html()).toContain(ENDED);
    h.handoff = { purpose: 'integration', provider: 'zoom', workspace: 'Asha Sweets', csrf: null };
    h.configured = false;
    expect(await html()).toContain(ENDED);
    Object.assign(h, { handoff: { purpose: 'meta_ads', workspace: 'Asha Sweets', csrf: null }, ads: false });
    const out = await html();
    expect(out).toContain(ENDED);
    expect(out).not.toMatch(/<button|<a[\s>]|Asha/);
  });

  it('names the WhatsApp number instead for that purpose, with one optional PIN box, and ends without its settings', async () => {
    h.handoff = { purpose: 'whatsapp_signup', workspace: 'Asha Sweets', requestedBy: 'a***@example.com', csrf: null };
    h.ads = false;
    const out = await html();
    for (const text of ['Connect a WhatsApp number', 'Asha Sweets', 'Requested by a***@example.com',
      'Continue only if you opened this page yourself from the app.', 'Continue with Facebook', 'Two-step PIN of the number']) expect(out).toContain(text);
    expect(out).not.toContain('Facebook ad');
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out.match(/<input/g)).toHaveLength(1);
    expect(out).not.toMatch(/<a[\s>]|<nav|href=/);
    h.signup = false;
    expect(await html()).toContain(ENDED);
  });

  it('names the service, asks only what must be known before its sign-in, and has one button and no link', async () => {
    const shown = { purpose: 'integration', workspace: 'Asha Sweets', requestedBy: 'a***@example.com', csrf: null };
    Object.assign(h, { configured: true, settings: null, handoff: { ...shown, provider: 'zoom' } });
    const zoom = await html();
    for (const text of ['Connect The Service', 'Asha Sweets', 'Requested by a***@example.com', 'Continue to The Service']) expect(zoom).toContain(text);
    expect(zoom).not.toMatch(/<input|Facebook/);
    h.handoff = { ...shown, provider: 'shopify' };
    const shop = await html();
    expect(shop).toContain('Address of your store');
    expect(shop.match(/<input/g)).toHaveLength(1);
    // Salesforce starts from the choices of the stored connection, so signing in again changes nothing by itself.
    Object.assign(h, { handoff: { ...shown, provider: 'crm:salesforce' }, settings: { provider_options: { environment: 'sandbox', create_as: 'contact' } } });
    const crm = await html();
    expect([...crm.matchAll(/<input[^>]*checked=""[^>]*>/g)].map(([tag]) => /value="(\w+)"/.exec(tag)![1])).toEqual(['sandbox', 'contact']);
    for (const out of [zoom, shop, crm]) {
      expect(out.match(/<button/g)).toHaveLength(1);
      expect(out).not.toMatch(/<a[\s>]|<nav|href=/);
    }
  });

  it('ends an integration with one fixed sentence, whatever the address says', async () => {
    const done = async (result?: string, note?: string) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en as AbstractIntlMessages}>
      {await HandoffDonePage({ searchParams: Promise.resolve({ ...(result === undefined ? {} : { result }), note }) })}</NextIntlClientProvider>);
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', 'true');
    try {
      expect(await done()).toContain(en.MobileHandoff.done);
      for (const result of HANDOFF_RESULTS) {
        const text = result === 'ended' ? ENDED : en.MobileHandoff.integration.errors[result];
        expect(renderToStaticMarkup(<>{text}</>)).toBeTruthy();
        expect(await done(result)).toContain(renderToStaticMarkup(<>{text}</>));
      }
      for (const result of ['https://elsewhere.test', 'invalidShop', '']) expect(await done(result)).toContain(en.MobileHandoff.integration.errors.notFinished);
      expect(await done(undefined, 'app_left')).toContain('did not confirm');
      expect(await done(undefined, 'cancel_not_allowed')).toContain(en.Settings.shopify.outcomes.cancel_not_allowed);
      expect(await done(undefined, 'https://elsewhere.test')).not.toContain('<p');
      vi.stubEnv('MOBILE_HANDOFF_ENABLED', '');
      expect(await done()).toContain(ENDED);
    } finally { vi.unstubAllEnvs(); }
  });

  it('has no word about plans, prices or billing in any of its texts', () => {
    expect(JSON.stringify(en.MobileHandoff)).not.toMatch(/\b(plans?|pric\w*|billing|upgrade|subscri\w*|pay\w*|buy|purchase|trial)\b/i);
  });
});
