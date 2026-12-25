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

/** Very large letters, smaller on phones. */
const poster = (px: number, phonePx: number, more?: FieldValues): FieldValues => ({ px, phonePx, weight: 'bold', spacing: 'tight', leading: 'tight', ...more });
const soft = { corners: 'large', shadow: 'medium' };

export const READY_SECTIONS: readonly ReadySection[] = [
  {
    id: 'poster', group: 'top',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one', height: 'large' }, style: { back: 'color', backColor: '#171412', width: 'full', inner: 'medium' },
      items: [
        { kind: 'label', text: t('posterLabel'), tone: 'outline', ...center }, heading(t('poster'), 'huge', { ...poster(96, 44), ...center, above: 12, enter: 'up' }),
        text(t('posterText'), 'large', center), button(t('shopNow'), 'accent', { ...center, buttonSize: 'large', buttonIcon: 'arrow', above: 16, hover: 'lift' }),
      ],
    }),
  },
  {
    id: 'window', group: 'top',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'bit_right', valign: 'middle', gap: 'large' }, style: { scheme: 'card', width: 'full', top: 24, bottom: 24 },
      items: [
        ...column(1, { kind: 'label', text: t('windowLabel'), tone: 'accent' }, heading(t('window'), 'huge', { ...poster(64, 38), above: 8 }), text(t('windowText'), 'large'), button(t('seeAll'), 'filled', { buttonSize: 'large', buttonIcon: 'arrow', above: 12, hover: 'lift' })),
        ...column(2, image('wide', { corners: 'large', shadow: 'strong', enter: 'right' })),
      ],
    }),
  },
  {
    id: 'launch', group: 'top',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one' }, style: { back: 'blend', backColor: '#0f2a3d', backColor2: '#173f4f', angle: 120, width: 'full', top: 40, bottom: 40 },
      items: [
        { kind: 'label', text: t('launchLabel'), tone: 'accent', ...center }, heading(t('launch'), 'huge', { ...poster(72, 38), ...center }), text(t('launchText'), 'large', center),
        { kind: 'countdown', ...center, above: 12 }, button(t('seeAll'), 'outline', { ...center, above: 12 }),
      ],
    }),
  },
  {
    id: 'rack', group: 'products',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'most_right', valign: 'middle', gap: 'large' }, style: { space: 'large' },
      items: [
        ...column(1, heading(t('rack'), 'large', poster(44, 30)), text(t('rackText')), button(t('seeAll'), 'outline', { buttonIcon: 'arrow' })),
        ...column(2, { kind: 'products', limit: 6, view: 'slider', columns: '3' }),
      ],
    }),
  },
  {
    id: 'tiles', group: 'products',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two_left', gap: 'small' },
      items: [
        ...column(1, image('wide', { corners: 'large', hover: 'grow' }), heading(t('tiles'), 'medium', { fill: '#1d2b24', textColor: '#ffffff', pad: 32, corners: 'large', ...poster(40, 28) })),
        ...column(2, image('square', { corners: 'large', hover: 'grow' }), button(t('shopNow'), 'filled', { buttonSize: 'large', buttonWide: 'full', buttonIcon: 'bag' })),
      ],
    }),
  },
  {
    id: 'stairs', group: 'story',
    layout: () => ({
      type: 'blocks', settings: { split: 'three', phone: 'side', gap: 'normal' }, style: { space: 'large' },
      items: [1, 2, 3].flatMap((n) => column(n, image('portrait', { ...soft, above: [0, 72, 144][n - 1], enter: 'up' }))),
    }),
  },
  {
    id: 'words', group: 'story',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one' }, style: { inner: 'medium', top: 40, bottom: 40 },
      items: [heading(t('words'), 'huge', { px: 60, phonePx: 32, weight: 'light', leading: 'tight', ...center, enter: 'fade' }), { kind: 'line', width: 12, thick: 3, above: 12 }, text(t('wordsText'), 'large', center)],
    }),
  },
  {
    id: 'ticks', group: 'trust',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'two', valign: 'middle', gap: 'large' }, style: { scheme: 'card', width: 'full' },
      items: [
        ...column(1, image('square', soft)),
        ...column(2, heading(t('ticks'), 'large', poster(48, 32)), { kind: 'list', points: t('ticksList'), mark: 'check', textSize: 'large', above: 8 }, button(t('seeAll'), 'filled', { buttonIcon: 'arrow', above: 12 })),
      ],
    }),
  },
  {
    id: 'answers', group: 'trust',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'bit_right', gap: 'large' }, style: { space: 'large' },
      items: [
        ...column(1, heading(t('answers'), 'large', poster(48, 32)), text(t('answersText'), 'large'), { kind: 'chat', buttonLabel: t('chatButton'), above: 8 }),
        ...column(2, ...[1, 2, 3].map((n) => ({ kind: 'fold', question: t(`ask${n}`), answer: t(`answer${n}`), folded: n === 1 ? 'open' : 'closed', border: 1, corners: 'medium', pad: 16 }))),
      ],
    }),
  },
  {
    id: 'voice', group: 'trust',
    layout: () => ({
      type: 'blocks', settings: { split: 'one' }, style: { scheme: 'primary', width: 'full', inner: 'medium', top: 32, bottom: 32 },
      items: [image('round', { width: 14, ...center }), { kind: 'quote', px: 34, phonePx: 22, leading: 'normal', ...center }],
    }),
  },
  {
    id: 'meet', group: 'connect',
    layout: (t) => ({
      type: 'blocks', settings: { split: 'one' }, style: { back: 'color', backColor: '#171412', corners: 'large', inner: 'narrow', top: 40, bottom: 40 },
      items: [heading(t('meet'), 'huge', { ...poster(56, 34), ...center }), text(t('meetText'), 'large', center), { kind: 'social', ...center, above: 12 }, { kind: 'chat', buttonLabel: t('chatButton'), ...center }],
    }),
  },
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
