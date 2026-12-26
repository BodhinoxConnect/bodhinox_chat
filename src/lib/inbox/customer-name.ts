/**
 * The name customers see above a member's WhatsApp text replies (A03, 235, while INBOX_TEAM_TOOLS_ENABLED and the workspace
 * setting show_agent_name are on). WhatsApp has no field for it, so the send route puts "*Name*" and a new line before the
 * text. Pure and client-safe.
 *
 * A name has 1 to 40 characters: letters of any script, spaces, dots, hyphens and apostrophes, starting with a letter. No
 * formatting signs, digits, line breaks or invisible characters, and nothing WhatsApp could turn into a link ("asha.com").
 */

/** WhatsApp takes at most this many characters in one text, name included. */
export const WHATSAPP_TEXT_LIMIT = 4096;
export const MAX_CUSTOMER_NAME = 40;

// U+200C and U+200D shape letters in Indian scripts and Arabic; anywhere but after a letter they are only invisible.
const NAME = /^(?=\p{L})(?:[\p{L}\p{M}][\u200c\u200d]?|[ .'’-])+$/u;
const LINK_DOT = /\.[\p{L}][\p{L}\p{M}\u200c\u200d]/u;

/** The name as it is stored and sent, or null when it breaks a rule. */
export function parseCustomerName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const name = value.normalize('NFC').replace(/ +/g, ' ').replace(/^ | $/g, '');
  return NAME.test(name) && !LINK_DOT.test(name) && [...name].length <= MAX_CUSTOMER_NAME ? name : null;
}

/** For a member who chose none: the first word of the profile name, without what a name may not have. Null when nothing is left. */
export function fallbackCustomerName(profileName: string | null | undefined): string | null {
  const word = (profileName ?? '').slice(0, 200).normalize('NFC').trim().split(/\s+/)[0];
  const clean = word.replace(/[^\p{L}\p{M}.'’\u200c\u200d-]/gu, '').replace(/^[^\p{L}]+/u, '');
  const link = clean.search(LINK_DOT);
  return parseCustomerName([...(link < 0 ? clean : clean.slice(0, link))].slice(0, MAX_CUSTOMER_NAME).join(''));
}

const prefix = (name: string) => `*${name}*\n`;

/** What WhatsApp gets. The stored text stays without the name, so sending it again never doubles it. */
export const withCustomerName = (name: string, text: string): string => prefix(name) + text;

/** How many characters a text may have under this name (null: no name is sent). The composer and the send route both use it. */
export const customerNameTextLimit = (name: string | null): number => WHATSAPP_TEXT_LIMIT - (name ? prefix(name).length : 0);
