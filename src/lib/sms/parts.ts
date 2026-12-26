// v2.3-a: how many SMS a text is sent (and billed) as: 160 characters, or 153 per part when joined, in the plain GSM alphabet; 70 or 67 as
// soon as one character is outside it (any Indian language, an emoji). A character is never split over two parts.
const GSM = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
/** These take two places in the GSM alphabet. */
const GSM_DOUBLE = new Set('^{}\\[~]|€\f');

export interface SmsParts { unicode: boolean; length: number; parts: number }

export function smsParts(text: string): SmsParts {
  const chars = [...text];
  const unicode = chars.some((c) => !GSM.has(c) && !GSM_DOUBLE.has(c));
  const sizes = chars.map((c) => (unicode ? c.length : GSM_DOUBLE.has(c) ? 2 : 1));
  const length = sizes.reduce((sum, n) => sum + n, 0);
  const [single, joined] = unicode ? [70, 67] : [160, 153];
  if (length <= single) return { unicode, length, parts: length ? 1 : 0 };
  let parts = 1, used = 0;
  for (const size of sizes) {
    if (used + size > joined) { parts += 1; used = 0; }
    used += size;
  }
  return { unicode, length, parts };
}
