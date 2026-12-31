// Settings › WhatsApp: the guide for a number with another provider (backlog 362) and what a refusal of the Facebook window says, in
// the words an admin reads. No DOM: see src/test/hook-runner.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ error: vi.fn(), listen: null as null | ((event: unknown) => void), locale: 'en' }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const { createTranslator } = await original<typeof import('next-intl')>();
  const made = new Map<string, unknown>();
  return { useTranslations: (namespace: string) => {
    const key = `${h.locale}:${namespace}`;
    if (!made.has(key)) made.set(key, createTranslator({ locale: h.locale, namespace, messages: JSON.parse(readFileSync(`${process.cwd()}/messages/${h.locale}.json`, 'utf8')),
      onError: (error) => { throw error; } }));
    return made.get(key);
  } };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn(), message: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { elements, find, labelled, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { EmbeddedSignupButton } from './embedded-signup-button';
import { WhatsAppConnectChooser } from './whatsapp-connect-chooser';

beforeEach(() => {
  h.error.mockReset();
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', '1234');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', '5678');
});
afterEach(() => { h.locale = 'en'; vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it.each(['en', 'es', 'ko', 'pt', 'hi', 'te', 'ta', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa'])('the guide goes page by page and back, then to Facebook, in %s', (locale) => {
  h.locale = locale;
  const page = mount(() => WhatsAppConnectChooser({ onConnected: vi.fn(), onPin: vi.fn(), onAddManually: vi.fn(), moveGuide: true }));
  const all = JSON.parse(readFileSync(`${process.cwd()}/messages/${locale}.json`, 'utf8'));
  const own = all.whatsappNumbers.chooser.provider as Record<string, string>;
  const drawn = () => elements(page.result());
  const steps = () => drawn().filter((e) => e.name === 'li').map((e) => text(e.props.children));
  const press = (label: string) => {
    (drawn().find((e) => e.name === 'Button' && (labelled(label)(e.props) || text(e.props.children) === label))!.props.onClick as () => void)();
    page.rerender();
  };
  const signup = find(drawn(), 'EmbeddedSignupButton')!.props as unknown as { openRef: { current: () => void } };
  signup.openRef.current = vi.fn();
  (find(drawn(), 'GroupedListRow', (p) => p.title === own.title)!.props.onClick as () => void)();
  page.rerender();
  expect(steps()).toEqual([own.access, own.twoStep]);
  press(own.next);
  expect(steps()).toEqual([own.routing, own.release, own.leaves]);
  press(own.back);
  expect(steps()).toEqual([own.access, own.twoStep]);
  press(own.back);
  expect(steps()).toEqual([]);
  (find(drawn(), 'GroupedListRow', (p) => p.title === own.title)!.props.onClick as () => void)();
  page.rerender();
  press(own.next);
  expect(signup.openRef.current).not.toHaveBeenCalled();
  press(all.Settings.embeddedSignup.continue);
  expect(signup.openRef.current).toHaveBeenCalledOnce();
});

it('says what to do for a code of the Facebook window: another number first, and what deleting costs', async () => {
  vi.stubGlobal('window', { addEventListener: (_: string, fn: (event: unknown) => void) => { h.listen = fn; }, removeEventListener: vi.fn(),
    FB: { init: vi.fn(), login: vi.fn() } });
  const openRef = { current: null as null | (() => void) };
  const page = mount(() => EmbeddedSignupButton({ canEdit: true, onConnected: vi.fn(), onPin: vi.fn(), openRef }));
  await page.settle();
  openRef.current!();
  page.rerender();
  (find(elements(page.result()), 'form')!.props.onSubmit as (e: unknown) => void)({ preventDefault: vi.fn() });
  await page.settle();
  h.listen!({ origin: 'https://www.facebook.com', data: { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'x', error_code: 3441070 } } });
  expect(h.error.mock.calls).toEqual([['This number is in use on WhatsApp. Use another number. Or delete its WhatsApp account first: that removes the account and its chats for good.']]);
});
