/**
 * Ready-made sections of the store builder: whole layouts the owner adds with one press and then edits like any other section. Each is made
 * of the section types the shop already draws, so it follows the shop's own colors and fonts and nothing new has to be stored.
 *
 * The words come from `t` (Commerce.storeReady) and are true for any shop: no numbers, reviews, discounts or delivery promises. Pictures,
 * products and videos are empty; the shop adds its own. Client-safe.
 */
import { newSection, parseSection, type FieldValues, type SectionGroup, type SectionStyle, type ShopSection, type ShopSectionType } from './shop-sections';

/** Translations of the namespace Commerce.storeReady. */
export type ReadyT = (key: string) => string;

interface Layout { type: ShopSectionType; settings?: FieldValues; items?: FieldValues[]; style?: SectionStyle }
export interface ReadySection {
  /** Also the key of its name: names.<id>. */
  id: string;
  /** The group of the section picker it belongs to. */
  group: SectionGroup;
  layout: (t: ReadyT) => Layout;
}

const heading = (text: string, size = 'large', more?: FieldValues): FieldValues => ({ kind: 'heading', text, size, ...more });
const text = (words: string, textSize = 'normal', more?: FieldValues): FieldValues => ({ kind: 'text', text: words, textSize, ...more });
const button = (buttonLabel: string, tone = 'filled', more?: FieldValues): FieldValues => ({ kind: 'button', buttonLabel, buttonLink: '/all', tone, ...more });
const image = (shape: string, more?: FieldValues): FieldValues => ({ kind: 'image', shape, ...more });
/** Blocks in one column. */
const column = (col: number, ...items: FieldValues[]): FieldValues[] => items.map((item) => ({ ...item, col }));
const center = { align: 'center' };

export const READY_SECTIONS: readonly ReadySection[] = [
  {
    id: 'splash', group: 'top',
    layout: (t) => ({ type: 'banner', settings: { style: 'full', height: 'large', align: 'center', overlay: 45, heading: t('splash'), text: t('splashText'), buttonLabel: t('shopNow'), buttonLink: '/all' }, style: { width: 'full' } }),
  },
  {
    id: 'duo', group: 'top',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two', valign: 'middle', gap: 'large' },
      items: [...column(1, heading(t('duo'), 'huge', { phoneSize: 'large' }), text(t('duoText'), 'large'), button(t('shopNow'))), ...column(2, image('square'))],
    }),
  },
  {
    id: 'hello', group: 'top',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one' }, style: { scheme: 'primary', width: 'full', space: 'large' },
      items: [heading(t('hello'), 'huge', { ...center, phoneSize: 'large' }), text(t('helloText'), 'large', center), button(t('shopNow'), 'accent', center)],
    }),
  },
  {
    id: 'star', group: 'products',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two', valign: 'middle', gap: 'large' }, style: { scheme: 'card', width: 'full' },
      items: [...column(1, heading(t('star')), text(t('starText')), button(t('seeAll'), 'outline')), ...column(2, { kind: 'product' })],
    }),
  },
  {
    id: 'shelf', group: 'products',
    layout: (t) => ({ type: 'product_grid', settings: { title: t('shelf'), limit: 8, view: 'slider' }, style: { scheme: 'card', width: 'full' } }),
  },
  {
    id: 'ways', group: 'products',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'three', box: 'card' },
      items: [1, 2, 3].flatMap((n) => column(n, image('wide'), heading(t(`way${n}`), 'small'), text(t(`way${n}Text`), 'small'), button(t('haveALook'), 'plain'))),
    }),
  },
  {
    id: 'maker', group: 'story',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two', valign: 'middle', gap: 'large' }, style: { space: 'large' },
      items: [...column(1, image('portrait')), ...column(2, heading(t('maker')), text(t('makerText'), 'large'))],
    }),
  },
  {
    id: 'pictures', group: 'story',
    layout: () => ({ type: 'blocks', settings: { split: 'three', gap: 'small', phone: 'side' }, items: [1, 2, 3].flatMap((n) => column(n, image('portrait'))) }),
  },
  {
    id: 'letter', group: 'story',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one' }, style: { scheme: 'accent', width: 'full', space: 'large' },
      items: [heading(t('letter'), 'large', center), text(t('letterText'), 'large', center)],
    }),
  },
  {
    id: 'film', group: 'story',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two_left', valign: 'middle', gap: 'large' },
      items: [...column(1, { kind: 'video' }), ...column(2, heading(t('film'), 'medium'), text(t('filmText')), button(t('seeAll'), 'outline'))],
    }),
  },
  {
    id: 'points', group: 'trust',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'three', box: 'outline' },
      items: ['star', 'support', 'badge'].flatMap((icon, i) => column(i + 1, { kind: 'icon', icon, ...center }, heading(t(`point${i + 1}`), 'small', center), text(t(`point${i + 1}Text`), 'small', center))),
    }),
  },
  {
    id: 'steps', group: 'trust',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'three' }, style: { scheme: 'dark', width: 'full', space: 'large' },
      items: [1, 2, 3].flatMap((n) => column(n, heading(`${n}. ${t(`step${n}`)}`, 'medium'), text(t(`step${n}Text`)))),
    }),
  },
  {
    id: 'before', group: 'trust',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two', box: 'card' },
      items: [...column(1, heading(t('before'), 'medium'), text(t('beforeText'))), ...column(2, heading(t('know'), 'medium'), text(t('knowText')))],
    }),
  },
  {
    id: 'chat', group: 'connect',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two_left', valign: 'middle' }, style: { scheme: 'primary' },
      items: [...column(1, heading(t('chat'), 'medium'), text(t('chatText'))), ...column(2, { kind: 'chat', buttonLabel: t('chatButton'), align: 'right', phoneAlign: 'left' })],
    }),
  },
  {
    id: 'follow', group: 'connect',
    layout: (t) => ({ type: 'signup', settings: { heading: t('follow'), text: t('followText'), buttonLabel: t('followButton') }, style: { scheme: 'accent', width: 'full' } }),
  },
];

/** The section itself, checked like one the owner saves: a text that is too long throws here, never at a later save. */
export function readySection({ layout }: ReadySection, t: ReadyT, id: string): ShopSection {
  const { type, settings, items, style } = layout(t);
  const base = newSection(type, id);
  return parseSection({ ...base, settings: { ...base.settings, ...settings }, items: items ?? base.items, style }, 'section');
}
