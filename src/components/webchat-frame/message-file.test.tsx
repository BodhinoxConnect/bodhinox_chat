// v1.2-w5: a click on a file whose link expired opens its tab inside the click (popup blockers refuse
// one opened after a request) and sends it to the renewed link.
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), useState: (value: unknown) => [value, () => undefined] }));

import { MessageFile } from './message-file';

const link = (expires: number) => `https://app.test/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/media/33333333-3333-4333-8333-333333333333?e=${expires}&s=x`;
const now = Math.floor(Date.now() / 1000);
const click = (url: string, onRenew: (id: string) => Promise<string | null>) => {
  const element = MessageFile({ id: 'm1', file: { url, name: 'a.pdf', mime: 'application/pdf' }, caption: null, onRenew }) as
    { props: { onClick: (event: unknown) => void } };
  const preventDefault = vi.fn();
  element.props.onClick({ preventDefault });
  return preventDefault;
};
afterEach(() => vi.unstubAllGlobals());

it('opens the tab before the renewal answers, without an opener, then navigates it', async () => {
  const tab = { opener: 'frame' as unknown, location: { href: '' } };
  const open = vi.fn(() => tab);
  vi.stubGlobal('window', { open });
  let answer: (url: string | null) => void = () => undefined;
  const prevented = click(link(now - 60), () => new Promise((resolve) => { answer = resolve; }));
  expect(prevented).toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith('', '_blank');
  expect(tab).toEqual({ opener: null, location: { href: '' } });
  answer(link(now + 600));
  await vi.waitFor(() => expect(tab.location.href).toBe(link(now + 600)));
});

it('leaves a live link to the browser', () => {
  const open = vi.fn(), renew = vi.fn(async () => null);
  vi.stubGlobal('window', { open });
  expect(click(link(now + 600), renew)).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(renew).not.toHaveBeenCalled();
});
