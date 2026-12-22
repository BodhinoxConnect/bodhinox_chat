/**
 * Ready-made festival looks: a greeting and a row of products, added together with one press. Built like shop-ready-sections.ts, from
 * section types the shop already draws, in its own colors only (a color scheme), with no pictures, dates, prices or claims.
 *
 * The words come from `t` (Commerce.storeReady): festive.button and festive.<id>.name, heading, text and shelf. Client-safe.
 */
import { readySection, type ReadySection, type ReadyT } from './shop-ready-sections';
import type { ShopSection } from './shop-sections';
import type { ShopScheme } from './shop-templates';

export const FESTIVE_IDS = ['diwali', 'holi', 'eid', 'christmas', 'newYear', 'summerSale'] as const;
export type FestiveId = (typeof FESTIVE_IDS)[number];

/** The greeting's color scheme, a button that stands out on it, and the icon over the words. */
const LOOKS: Record<FestiveId, { scheme: ShopScheme; tone: 'accent' | 'filled'; icon: 'star' | 'leaf' | 'badge' }> = {
  diwali: { scheme: 'dark', tone: 'accent', icon: 'star' },
  holi: { scheme: 'accent', tone: 'filled', icon: 'star' },
  eid: { scheme: 'primary', tone: 'accent', icon: 'star' },
  christmas: { scheme: 'primary', tone: 'accent', icon: 'leaf' },
  newYear: { scheme: 'dark', tone: 'accent', icon: 'star' },
  summerSale: { scheme: 'accent', tone: 'filled', icon: 'badge' },
};

const center = { align: 'center' };

/** The sections of a look, checked like ones the owner saves. */
export function festiveSections(id: FestiveId, t: ReadyT, newId: () => string): ShopSection[] {
  const { scheme, tone, icon } = LOOKS[id];
  const words = (key: string) => t(`festive.${id}.${key}`);
  const layouts: ReadySection['layout'][] = [
    () => ({
      type: 'blocks', settings: { split: 'one' }, style: { scheme, width: 'full', space: 'large', inner: 'medium' },
      items: [
        { kind: 'icon', icon, ...center },
        { kind: 'heading', text: words('heading'), size: 'huge', phoneSize: 'large', ...center },
        { kind: 'text', text: words('text'), textSize: 'large', ...center },
        { kind: 'button', buttonLabel: t('festive.button'), buttonLink: '/all', tone, ...center },
      ],
    }),
    () => ({ type: 'product_grid', settings: { title: words('shelf'), limit: 8, view: 'slider' } }),
  ];
  return layouts.map((layout) => readySection({ id, group: 'top', layout }, t, newId()));
}
