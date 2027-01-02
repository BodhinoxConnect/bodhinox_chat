// Backlog 189: from the finish answer to the thank-you card, and what the card does over time (no DOM: src/test/hook-runner.ts).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount } from '@/test/hook-runner';

vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
const t = vi.hoisted(() => Object.assign((key: string) => key, { has: () => true }));
vi.mock('next-intl', () => ({ useTranslations: () => t }));
const api = vi.hoisted(() => ({ load: vi.fn(), open: vi.fn(), save: vi.fn() }));
vi.mock('./web-form-api', async (original) => ({
  ...(await original<typeof import('./web-form-api')>()), loadPublicForm: api.load, openPublicDraft: api.open, savePublicStep: api.save,
}));

import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { FinishedCard, LEAVE_AFTER_MS, PublicWebForm } from './public-web-form';

type Any = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function find(node: ReactNode, type: unknown): Any | undefined {
  if (Array.isArray(node)) return node.map((n) => find(n, type)).find(Boolean);
  if (!isValidElement(node)) return undefined;
  const el = node as Any;
  return el.type === type ? el : find(el.props.children, type);
}
const ADDRESS = { type: 'url', url: 'https://example.com/next' } as const;

/** The card with stand-ins for its heading and link, put in place before its effects run, as the browser does. */
function card(after?: Parameters<typeof FinishedCard>[0]['after']) {
  const focus = vi.fn(), click = vi.fn();
  const run = mount(() => {
    const view = FinishedCard({ name: 'Signup', message: 'Thanks', after });
    (find(view, 'h1')!.props.ref as { current: unknown }).current = { focus };
    const link = find(view, 'a');
    if (link) (link.props.ref as { current: unknown }).current = { click };
    return view;
  });
  return { focus, click, press: () => (find(run.result(), 'a')!.props.onClick as () => void)(), ...run };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal('window', { location: { href: 'https://app.example.test/f/abcdefghijkl' }, localStorage: store, sessionStorage: store });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('gives the card what came with the finish answer', async () => {
  api.load.mockResolvedValue({ ok: true, status: 200, data: { name: 'Signup', success_message: 'Thanks',
    definition: { version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send', fields: [] }] } } });
  api.open.mockResolvedValue({ ok: true, status: 201, data: { token: 'T', step: 0, answers: {} } });
  api.save.mockResolvedValue({ ok: true, status: 200, data: { step: 1, finished: true, after: ADDRESS } });
  const page = mount(() => PublicWebForm({ formKey: 'abcdefghijkl' }));
  await page.settle();
  (find(page.result(), 'form')!.props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await page.settle();
  expect(api.save).toHaveBeenCalledWith('abcdefghijkl', expect.objectContaining({ token: 'T', finish: true }));
  expect(find(page.result(), FinishedCard)!.props).toEqual({ name: 'Signup', message: 'Thanks', after: ADDRESS });
});

it('gives "Try again" a solid card behind the card\'s words, in dark mode too', async () => {
  api.load.mockResolvedValue({ ok: false, status: 429 });
  const page = mount(() => PublicWebForm({ formKey: 'abcdefghijkl' }));
  await page.settle();
  const button = find(page.result(), Button)!;
  const classes = cn(buttonVariants({ variant: 'outline', className: button.props.className as string })).split(' ');
  expect(classes).toEqual(expect.arrayContaining(['bg-card', 'text-card-foreground', 'dark:bg-card', 'dark:hover:bg-muted']));
  expect(classes.filter((c) => c.startsWith('dark:') && c.includes('bg-input'))).toEqual([]);
});

it('focuses the heading, and clicks its own link after five seconds for an address only', () => {
  expect(LEAVE_AFTER_MS).toBe(5000);
  const address = card(ADDRESS), file = card({ type: 'file', name: 'a.pdf', url: '/file' }), message = card();
  for (const { focus } of [address, file, message]) expect(focus).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(4999);
  expect(address.click).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect([address.click.mock.calls.length, file.click.mock.calls.length]).toEqual([1, 0]);
});

it('never leaves by itself after the visitor pressed Continue, or once the card is gone', () => {
  const pressed = card(ADDRESS), gone = card(ADDRESS);
  pressed.press();
  gone.unmount();
  vi.advanceTimersByTime(60_000);
  expect([pressed.click.mock.calls.length, gone.click.mock.calls.length]).toEqual([0, 0]);
});
