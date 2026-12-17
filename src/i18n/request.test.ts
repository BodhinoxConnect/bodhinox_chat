// The server catalogue (and so the browser's: the root layout sends getMessages() to the provider).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cookie: undefined as string | undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (h.cookie === undefined ? undefined : { value: h.cookie }) }) }));
vi.mock('next-intl/server', () => ({ getRequestConfig: (fn: unknown) => fn }));

import ar from '../../messages/ar.json';
import en from '../../messages/en.json';
import es from '../../messages/es.json';
import hi from '../../messages/hi.json';
import { clientMessages } from '@/lib/webchat/frame-messages';
import config from './request';

type Messages = typeof en;
const load = config as unknown as () => Promise<{ locale: string; messages: Messages }>;

beforeEach(() => {
  h.cookie = undefined;
  vi.stubEnv('APP_EXTRA_LOCALES', '');
  vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('request messages', () => {
  it('serves a core language as its file', async () => {
    h.cookie = 'es';
    expect(await load()).toEqual({ locale: 'es', messages: es });
  });

  it('serves Hindi with English for what it does not translate, merged once', async () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    h.cookie = 'hi';
    const first = await load();
    expect(first.locale).toBe('hi');
    expect(first.messages.Sidebar.inbox).toBe(hi.Sidebar.inbox);
    expect(first.messages.Sidebar.inbox).not.toBe(en.Sidebar.inbox);
    // The store and billing screens are Hindi; printed order documents stay in English.
    expect(first.messages.Commerce.orders.title).toBe(hi.Commerce.orders.title);
    expect(first.messages.Commerce.orders.title).not.toBe(en.Commerce.orders.title);
    expect(first.messages.Billing.title).toBe(hi.Billing.title);
    expect(first.messages.Billing.title).not.toBe(en.Billing.title);
    expect(first.messages.Commerce.documents.print).toEqual(en.Commerce.documents.print);
    expect((await load()).messages).toBe(first.messages);
    // The browser gets this same merged catalogue.
    expect(await clientMessages(first.messages, async () => null)).toBe(first.messages);
  });

  it('ignores a Hindi cookie while the switch is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'es');
    h.cookie = 'hi';
    expect(await load()).toEqual({ locale: 'es', messages: es });
  });

  it('serves Arabic with English for the screens it does not cover, only while the switch lists it', async () => {
    h.cookie = 'ar';
    expect(await load()).toEqual({ locale: 'en', messages: en });
    vi.stubEnv('APP_EXTRA_LOCALES', 'ar');
    const { locale, messages } = await load();
    expect(locale).toBe('ar');
    expect(messages.Sidebar.inbox).toBe(ar.Sidebar.inbox);
    expect(messages.Sidebar.inbox).not.toBe(en.Sidebar.inbox);
    expect(messages.Commerce.orders.title).toBe(en.Commerce.orders.title);
    expect(messages.Inbox.sendPaymentLink.defaultMessage).toBe(en.Inbox.sendPaymentLink.defaultMessage);
  });

  it.each(['../../package', 'xx', ''])('never imports for the cookie %j', async (cookie) => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi,ar');
    h.cookie = cookie;
    expect(await load()).toEqual({ locale: 'en', messages: en });
  });
});
