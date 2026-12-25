/**
 * The owner's own words for the two screens that have no page of their own: "page not found" and the locked shop. Kept as two
 * modules (`missing_page`, `lock_screen`); switched off, or left empty, the shop says its usual words. Client-safe.
 */
import { moduleOf, type ShopModules } from '@/lib/commerce/shop-sections';
import { str } from './section-kit';

export interface ScreenWords { heading: string | null; text: string | null; image: string | null; button: { label: string; link: string } | null }

export function screenWords(modules: ShopModules | undefined, id: 'missing_page' | 'lock_screen', image: (ref: string | null) => string | null): ScreenWords | null {
  const { on, settings } = moduleOf(modules, id);
  if (!on) return null;
  const label = str(settings, 'buttonLabel'), link = str(settings, 'buttonLink');
  return { heading: str(settings, 'heading'), text: str(settings, 'text'), image: image(str(settings, 'image')), button: label && link ? { label, link } : null };
}
