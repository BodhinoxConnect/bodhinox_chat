import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readSectionCode, sectionCode } from '@/lib/commerce/shop-section-code';
import { chatOnLeft, emptyContent, parseSection, readShopContent, type FieldValues } from '@/lib/commerce/shop-sections';
import { resolveTheme, ShopThemeError } from '@/lib/commerce/shop-templates';
import type { SectionContext } from './section-kit';
import type { ShopT } from './shop-link';
import { ShopSectionsView } from './shop-sections';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/s/demo', useSearchParams: () => new URLSearchParams() }));

const FILM = 'https://a.example/film.mp4', PICTURE = 'https://a.example/a.png';
const section = (type: string, settings: FieldValues, items: FieldValues[] = []) => parseSection({ id: 'sec001', type, settings, items }, 's');
const draw = (type: string, settings: FieldValues, items: FieldValues[] = []) => renderToStaticMarkup(<ShopSectionsView sections={[section(type, settings, items)]} ctx={{
  base: '/s/demo', handle: 'demo', shopName: 'Demo', theme: resolveTheme('wellness', {}), currency: 'INR', locale: 'en', products: [], categories: [], tree: [], whatsappPhone: null,
  contact: { phone: null, email: null, address: null, hours: null }, image: (ref: string | null) => ref, t: ((key: string) => key) as unknown as ShopT, now: 0,
} as unknown as SectionContext} />);
const refused = (backVideo: unknown) => { try { section('blocks', { backVideo } as FieldValues); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };

describe('a video behind a section', () => {
  it('is an https file, and not a link to YouTube', () => {
    expect(refused(FILM)).toBe(null);
    for (const link of ['http://a.example/a.mp4', 'javascript:alert(1)', 'https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://YOUTUBE.com/', 7,
      'https://127.0.0.1/a.mp4', 'https://2130706433/a.mp4', 'https://0x7f.1/a.mp4', 'https://[::1]/a.mp4', 'https://localhost/a.mp4', 'https://a.localhost/a.mp4', 'https://intranet/a.mp4', 'https://a.example:8443/a.mp4', 'https://10.0.0.1./a.mp4']) expect(refused(link)).toContain('backVideo');
  });
  it('goes by itself when an address that was stored is refused today, and other videos keep theirs', () => {
    const read = readShopContent({ ...emptyContent(), sections: [
      { id: 'sec001', type: 'blocks', settings: { backVideo: 'https://a.example:8443/a.mp4' }, items: [{ kind: 'video', video: 'https://a.example:8443/a.mp4' }] },
    ] }).sections[0];
    expect(read.settings).not.toHaveProperty('backVideo');
    expect(read.items[0].video).toBe('https://a.example:8443/a.mp4');
  });
  it('knows on which side the chat button is', () => {
    expect(chatOnLeft(undefined)).toBe(false);
    expect(chatOnLeft({ chat_button: { on: true, settings: { side: 'left' }, items: [] } })).toBe(true);
    expect(chatOnLeft({ chat_button: { on: false, settings: { side: 'left' }, items: [] } })).toBe(false);
  });
  it('adds nothing to a section without one', () => {
    for (const type of ['blocks', 'banner']) for (const key of ['backVideo', 'videoPhone']) expect(Object.keys(section(type, {}).settings)).not.toContain(key);
    expect(draw('blocks', { image: PICTURE }, [{ kind: 'text', text: 'Hi' }])).not.toContain('pb-[4.25rem]');
  });
  it('leaves the picture and the dark layer to the server, and the video to the browser', () => {
    for (const [type, items] of [['blocks', [{ kind: 'text', text: 'Hi' }]], ['blocks', [{ kind: 'search' }]], ['banner', []]] as [string, FieldValues[]][]) {
      const html = draw(type, { image: PICTURE, backVideo: FILM }, items);
      expect(html).toContain(PICTURE);
      expect(html).not.toContain('<video');
      expect(html).not.toContain(FILM);
      expect(html).toContain('@3xl:pb-[4.25rem]!');
    }
  });
  it('puts something dark under the words while there is no picture', () => {
    expect(draw('blocks', { backVideo: FILM }, [{ kind: 'text', text: 'Hi' }])).toContain('bg-neutral-800');
    expect(draw('banner', { backVideo: FILM, style: 'split', heading: 'Hi' })).toContain('bg-neutral-800');
  });
  it('stays behind when a section goes to another shop', () =>
    expect(readSectionCode(sectionCode('One', section('blocks', { backVideo: FILM })))?.section.settings.backVideo ?? null).toBe(null));
});
