// v1.2-w4: the frame page exists only for a live widget while the switch is on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ gate: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => h.gate(...a) }));
vi.mock('@/components/webchat-frame/webchat-frame', () => ({ WebchatFrame: () => null }));

import WidgetFramePage, { generateMetadata } from './page';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const render = (key = KEY, search: Record<string, string> = {}) =>
  WidgetFramePage({ params: Promise.resolve({ key }), searchParams: Promise.resolve(search) });

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue({ accountId: 'a', widgetId: 'w', allowedDomains: ['shop.example.com'], away: true });
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/widget/frame/[key]', () => {
  it('is not found while the switch is off, before any gate call', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    await expect(render()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(h.gate).not.toHaveBeenCalled();
  });

  it('is not found for a malformed key without a gate call', async () => {
    await expect(render('wk_bad')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(h.gate).not.toHaveBeenCalled();
  });

  it('is not found when the gate refuses the widget', async () => {
    h.gate.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('renders the frame with the gate values and the preview flag', async () => {
    const element = await render(KEY, { preview: '1' }) as { props: Record<string, unknown> };
    expect(element.props).toEqual({ widgetKey: KEY, maxLength: 4000, pollOpenMs: 3000, pollClosedMs: 20000, away: true,
      allowedDomains: ['shop.example.com'], preview: true });
    expect(((await render()) as { props: { preview: boolean } }).props.preview).toBe(false);
  });

  it('is never indexed', async () => {
    expect((await generateMetadata()).robots).toEqual({ index: false, follow: false });
  });
});
