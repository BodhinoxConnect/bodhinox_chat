/**
 * The name customers see above a member's WhatsApp text replies (A03, 235, while INBOX_TEAM_TOOLS_ENABLED and the workspace
 * setting show_agent_name are on). WhatsApp has no field for it, so the send route puts "*Name*" and a new line before the
 * text. Pure and client-safe.
 *
 * A name has 1 to 40 characters: letters of any script, spaces, dots, hyphens and apostrophes, starting with a letter. No
 * formatting signs, digits, line breaks or invisible characters. A space follows every dot ("S.Kumar" is kept as "S. Kumar"),
 * so nothing in a name is ever a link WhatsApp opens ("asha.com" becomes "asha. com").
 */

/** WhatsApp takes at most this many characters in one text, name included. */
export const WHATSAPP_TEXT_LIMIT = 4096;
export const MAX_CUSTOMER_NAME = 40;

// U+200C and U+200D shape letters in Indian scripts and Arabic; anywhere but after a letter they are only invisible.
const NAME = /^(?=\p{L})(?:[\p{L}\p{M}][\u200c\u200d]?|[ .'’-])+$/u;
// Letters and marks that show nothing (the Hangul fillers, U+034F, variation selectors), all but the two joiners above.
const INVISIBLE = /[^\P{Default_Ignorable_Code_Point}\u200c\u200d]/gu;
const spaceAfterDots = (name: string) => name.replace(/\.(?=[^ .])/g, '. ');

/** The name as it is stored and sent, or null when it breaks a rule. */
export function parseCustomerName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const name = spaceAfterDots(value.normalize('NFC')).replace(/ +/g, ' ').replace(/^ | $/g, '');
  return NAME.test(name) && name.search(INVISIBLE) < 0 && [...name].length <= MAX_CUSTOMER_NAME ? name : null;
}

/**
 * For a member who chose none: the first word of the profile name, without what a name may not have, and the words after it while
 * there is only a title or an initial ("Dr. Asha", "K. Ravi"). Of an email address only the part before the @. Null when nothing is left.
 */
export function fallbackCustomerName(profileName: string | null | undefined): string | null {
  const words = spaceAfterDots((profileName ?? '').slice(0, 200).normalize('NFC').replace(/(\S)@\S*/g, '$1')).trim().split(/\s+/)
    .map((word) => word.replace(INVISIBLE, '').replace(/[^\p{L}\p{M}.'’\u200c\u200d-]/gu, '').replace(/^[^\p{L}]+/u, ''));
  if (!words[0]) return null;
  const full = words.findIndex((word) => !/^(?:.*\.|\p{L}?)$/u.test(word));
  return parseCustomerName([...words.slice(0, full < 0 ? words.length : full + 1).filter(Boolean).join(' ')].slice(0, MAX_CUSTOMER_NAME).join(''));
}

const prefix = (name: string) => `*${name}*\n`;

/** What WhatsApp gets. The stored text stays without the name, so sending it again never doubles it. */
export const withCustomerName = (name: string, text: string): string => prefix(name) + text;

/** How many characters a text may have under this name (null: no name is sent). The composer and the send route both use it. */
export const customerNameTextLimit = (name: string | null): number => WHATSAPP_TEXT_LIMIT - (name ? prefix(name).length : 0);
