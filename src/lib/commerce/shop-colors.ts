/**
 * The colors behind the names of a product's color option ("Maroon", "Azul marino", "Black & white"), for the color circles of the
 * product page. Pure. What comes back is always a plain '#rrggbb', never the name itself, so it is safe in a style.
 */
import type { FieldValues } from './shop-sections';

export interface Swatch { color: string; /** The other half, for two colors together. */ color2?: string }

const HEX = /^#[0-9a-f]{6}$/;

/** One way to write a name: no capitals, accents of Latin letters or double spaces, and "off-white" as "off white". */
const fold = (name: string) => name.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase().replace(/[\s_-]+/g, ' ').trim();

const COLOR_WORDS: ReadonlySet<string> = new Set(
  ['color', 'colour', 'colors', 'colours', 'shade', 'shades', 'colores', 'cor', 'cores', 'tono', '색상', '색깔', '컬러', 'रंग', 'రంగు', 'நிறம்'].map(fold));

/** Whether an option is the one that chooses a color; `own` is the option's name in this shop, for any other word. */
export function isColorOption(name: string, own?: string | null): boolean {
  const folded = fold(name);
  return COLOR_WORDS.has(folded) || (!!own && folded === fold(own));
}

const NAMES: ReadonlyMap<string, string> = new Map(([
  // White, cream and beige
  ['#ffffff', 'white, pure white, blanco, branco, 흰색, 하양, 하얀색, 화이트'],
  ['#faf6ec', 'off white, half white, blanco roto'],
  ['#fffff0', 'ivory, marfil, marfim, 아이보리'],
  ['#fff6d6', 'cream, crema, creme, 크림, 크림색'],
  ['#eadfc9', 'pearl, perla, perola, ecru'],
  ['#e8d9bd', 'beige, bege, 베이지, 베이지색'],
  ['#e3c9a3', 'nude, skin, sand, arena, areia'],
  ['#f7e7ce', 'champagne, champan, champanhe'],
  // Grey and black
  ['#000000', 'black, jet black, negro, preto, 검정, 검정색, 검은색, 블랙'],
  ['#808080', 'grey, gray, gris, cinza, 회색, 그레이'],
  ['#b8bcc2', 'ash, ash grey, ash gray, stone'],
  ['#36454f', 'charcoal, charcoal grey, charcoal gray, graphite, grafito, grafite, 차콜'],
  ['#708090', 'slate, slate grey, slate gray, steel, steel grey, steel gray'],
  // Brown
  ['#7b4a2a', 'brown, marron, marrom, cafe, castano, 갈색, 브라운'],
  ['#5a3221', 'chocolate, coffee, coffee brown, dark chocolate'],
  ['#b5835a', 'mocha, mocca, caramel, caramelo, biscuit, fawn'],
  ['#c19a6b', 'camel, khaki, caqui, 카키'],
  ['#d2b48c', 'tan, wheat'],
  ['#9a5b34', 'cinnamon, canela, almond, wood'],
  ['#b7410e', 'rust, rust orange, rust red, oxido, ferrugem'],
  ['#e2725b', 'terracotta, brick, brick orange'],
  // Red and wine
  ['#d21f26', 'red, rojo, vermelho, 빨강, 빨간색, 레드'],
  ['#9b111e', 'ruby, ruby red, cherry, cherry red, crimson, blood red'],
  ['#e8342a', 'scarlet, tomato, tomato red, vermilion, sindoor'],
  ['#b22234', 'brick red'],
  ['#800000', 'maroon, granate'],
  ['#722f37', 'wine, wine red, vino, vinho, 와인'],
  ['#800020', 'burgundy, burgundi, burdeos, bordo, 버건디'],
  // Pink
  ['#f78fb3', 'pink, rosa, 분홍, 분홍색, 핑크'],
  ['#f9c5d1', 'baby pink, blush, blush pink, powder pink'],
  ['#e6007e', 'rani, rani pink, hot pink, fuchsia, fuschia, fucsia'],
  ['#d6336c', 'dark pink, rose, rose pink, raspberry'],
  ['#c98a92', 'dusty pink, dusty rose, old rose, onion, onion pink'],
  ['#ff6f61', 'coral, coral pink, gajri, gajari, 코랄'],
  ['#fa8072', 'salmon, salmon pink'],
  ['#ffcba4', 'peach, peach pink, melocoton, pessego'],
  // Orange and yellow
  ['#f57c1f', 'orange, naranja, laranja, 주황, 주황색, 오렌지'],
  ['#ff9933', 'saffron, kesar, kesari, bhagwa'],
  ['#cc5500', 'burnt orange'],
  ['#ffbf00', 'amber, mango, mango yellow'],
  ['#ffd91a', 'yellow, amarillo, amarelo, 노랑, 노란색, 옐로우'],
  ['#fff04d', 'lemon, lemon yellow, limon'],
  ['#d9a21b', 'mustard, mustard yellow, mostaza, mostarda, 머스타드'],
  ['#e5a823', 'turmeric, haldi, haldi yellow, ochre, ocre'],
  // Green
  ['#2e8b3d', 'green, verde, 초록, 초록색, 녹색, 그린'],
  ['#006a4e', 'bottle green, verde botella, verde garrafa, forest green, emerald, emerald green, esmeralda'],
  ['#3f6212', 'mehendi, mehendi green, mehndi, mehndi green, henna, henna green'],
  ['#708238', 'olive, olive green, oliva, verde oliva, military green, army green, 올리브'],
  ['#8fbc5a', 'parrot green, pista, pista green, pistachio, pistachio green'],
  ['#a4d233', 'lime, lime green, lima, neon green'],
  ['#a8e6cf', 'mint, mint green, menta, 민트'],
  ['#9caf88', 'sage, sage green'],
  ['#2e8b6f', 'sea green, jade, jade green'],
  // Blue
  ['#1f5fd0', 'blue, azul, 파랑, 파란색, 블루'],
  ['#1b2a4e', 'navy, navy blue, azul marino, azul marinho, marino, midnight blue, 네이비, 남색'],
  ['#2a3fb5', 'royal blue, azul rey, azul royal, cobalt, cobalt blue, electric blue'],
  ['#7ec4ea', 'sky, sky blue, celeste, azul cielo, azul celeste, 하늘색, 스카이블루'],
  ['#b5d8f0', 'baby blue, powder blue, ice blue'],
  ['#4a6a8a', 'denim, denim blue, jean blue'],
  ['#283593', 'indigo, anil, ink blue'],
  ['#006d8f', 'peacock, peacock blue, firozi, petrol, petrol blue'],
  ['#005f56', 'peacock green, rama green'],
  ['#008080', 'teal, teal blue, teal green, rama, rama blue'],
  ['#30c5c5', 'turquoise, turquesa, aqua, cyan, sea blue, 청록색'],
  // Purple
  ['#7b2d9b', 'purple, violet, morado, purpura, violeta, roxo, 보라, 보라색, 퍼플'],
  ['#b998dc', 'lavender, lavanda, lilac, lila, 라벤더'],
  ['#c8a2c0', 'mauve, malva'],
  ['#6b2148', 'plum, ciruela, ameixa, jamun, aubergine, brinjal'],
  ['#c2127d', 'magenta'],
  // Metal
  ['#d4af37', 'gold, golden, dorado, dourado, oro, 금색, 골드'],
  ['#c0c0c0', 'silver, plateado, prateado, plata, prata, 은색, 실버'],
  ['#c9887a', 'rose gold, oro rosa, rosa oro, ouro rosa, rosa ouro, 로즈골드'],
  ['#e5e4e2', 'white gold, oro blanco, ouro branco, platinum, platino, platina, 화이트골드'],
  ['#b87333', 'copper, cobre'],
  ['#a97142', 'bronze, bronce, antique gold'],
  ['#8c8c94', 'gunmetal, gun metal, antique silver, oxidised silver, oxidized silver'],
] as const).flatMap(([hex, names]) => names.split(', ').map((name) => [fold(name), hex] as const)));

/** How far a word moves a color to white (over 0) or black (under 0). Spanish and Portuguese say it after the color. */
const SHADES: ReadonlyMap<string, number> = new Map([
  ['light', 0.45], ['claro', 0.45], ['clara', 0.45], ['pale', 0.65], ['dark', -0.4], ['oscuro', -0.4], ['oscura', -0.4], ['escuro', -0.4], ['escura', -0.4], ['deep', -0.25],
  ['연한', 0.45], ['밝은', 0.45], ['진한', -0.4], ['어두운', -0.4],
]);

const shaded = (hex: string, by: number) => `#${[1, 3, 5].map((at) => {
  const part = parseInt(hex.slice(at, at + 2), 16);
  return Math.round(part + ((by > 0 ? 255 : 0) - part) * Math.abs(by)).toString(16).padStart(2, '0');
}).join('')}`;

const BETWEEN = /[/&+,]|\s(?:and|with|y|con|e|com|및)\s/i;

/** The color (or two) of an option's value, the shop's own names first; null when it is not known. */
export function swatchOf(value: string, items: readonly FieldValues[]): Swatch | null {
  const known = (name: string): string | null => {
    const own = items.find((item) => typeof item.name === 'string' && item.name && typeof item.color === 'string' && HEX.test(item.color.toLowerCase()) && fold(item.name) === name);
    return own ? (own.color as string).toLowerCase() : HEX.test(name) ? name : NAMES.get(name) ?? null;
  };
  // "Bottle green" is in the list; of a name that is not, the last word is the color: "Tulip red".
  const one = (name: string): string | null => {
    const full = known(name);
    if (full) return full;
    const words = name.split(' ');
    for (const [shade, rest] of [[words[0], words.slice(1)], [words.at(-1)!, words.slice(0, -1)]] as const) {
      const by = SHADES.get(shade);
      const base = by && rest.length ? known(rest.join(' ')) ?? known(rest.at(-1)!) : null;
      if (by && base) return shaded(base, by);
    }
    return known(words.at(-1)!);
  };
  const full = known(fold(value));
  if (full) return { color: full };
  const halves = value.split(BETWEEN).map(fold);
  if (halves.length === 1) { const color = one(halves[0]); return color ? { color } : null; }
  // Three colors, or one that is not known, would be half the truth: the word says it better.
  const [color, color2] = halves.map(one);
  return halves.length === 2 && color && color2 ? { color, color2 } : null;
}
