// v1.2-w4: the frame page exists only for a live widget while the switch is on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ gate: vi.fn(), language: null as string | null }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(h.language ? { 'accept-language': h.language } : {}) }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => h.gate(...a) }));
vi.mock('@/components/webchat-frame/webchat-frame', () => ({ WebchatFrame: () => null }));

import ko from '../../../../../messages/ko.json';
import { DEFAULT_APPEARANCE } from '@/lib/webchat/appearance';
import WidgetFramePage, { generateMetadata } from './page';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const render = (key = KEY, search: Record<string, string> = {}) =>
  WidgetFramePage({ params: Promise.resolve({ key }), searchParams: Promise.resolve(search) });
type Provider = { props: { locale: string; messages: { WebchatWidget: { title: string } }; children: { props: Record<string, unknown> } } };
const page = async (search: Record<string, string> = {}) => (await render(KEY, search)) as unknown as Provider;
const GATE = { accountId: 'a', widgetId: 'w', allowedDomains: ['shop.example.com'], away: true, appearance: DEFAULT_APPEARANCE, unbranded: false };

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue(GATE);
  h.language = null;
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
    const { props } = (await page({ preview: '1' })).props.children;
    expect(props).toMatchObject({ widgetKey: KEY, maxLength: 4000, pollOpenMs: 3000, pollClosedMs: 20000, away: true,
      allowedDomains: ['shop.example.com'], preview: true });
    expect((await page()).props.children.props.preview).toBe(false);
  });

  it('[v1.2-w6] speaks the visitor\'s language, or the widget\'s fixed one, with only the widget\'s own strings', async () => {
    h.language = 'pt-BR,pt;q=0.9,en;q=0.8';
    const visitor = await page();
    expect(visitor.props.locale).toBe('pt');
    expect(Object.keys(visitor.props.messages)).toEqual(['WebchatWidget']);
    expect(visitor.props.messages.WebchatWidget.title).toBe('Fale conosco');
    h.gate.mockResolvedValue({ ...GATE, appearance: { ...DEFAULT_APPEARANCE, language: 'ko' } });
    expect((await page()).props.locale).toBe('ko');
  });

  it('[v1.2-w6] hands the client a computed branding flag', async () => {
    const branded = async (gate: object) => {
      h.gate.mockResolvedValue({ ...GATE, ...gate });
      return ((await page()).props.children.props.appearance as { branded: boolean }).branded;
    };
    const hidden = { ...DEFAULT_APPEARANCE, hide_branding: true };
    expect(await branded({ appearance: hidden })).toBe(true);
    expect(await branded({ appearance: hidden, unbranded: true })).toBe(false);
  });

  const meta = (key = KEY) => generateMetadata({ params: Promise.resolve({ key }) });

  it('is never indexed', async () => {
    expect((await meta()).robots).toEqual({ index: false, follow: false });
  });

  it('[v1.2-w6] titles the document in the visitor\'s language, and as before when nothing is served', async () => {
    h.language = 'ko-KR';
    expect((await meta()).title).toEqual({ absolute: ko.WebchatWidget.frameTitle });
    h.gate.mockResolvedValue(null);
    expect((await meta()).title).toEqual({ absolute: 'frameTitle' });
    h.gate.mockClear();
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await meta()).title).toEqual({ absolute: 'frameTitle' });
    expect(h.gate).not.toHaveBeenCalled();
  });
});
