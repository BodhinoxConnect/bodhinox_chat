// "Arrange inbox" (A03, 216): what one member chose, stored in member_preferences.inbox_layout. Pure (no I/O), so the
// browser can import it. The same check runs on every write and on every read, so an older or damaged value still opens.

import { isUuid } from './saved-filters';

/** Sections of the inbox menu a member can hide. The main folders always show. */
export const LAYOUT_SECTIONS = ['labels', 'tags', 'views', 'team'] as const;
export type LayoutSection = (typeof LAYOUT_SECTIONS)[number];

/** Cards of the chat's side panel a member can move, in the standard order. Status, consent, calls and channel stay on top. */
export const LAYOUT_CARDS = ['tags', 'details', 'notes', 'tasks', 'tickets', 'shop', 'crm', 'appointments', 'flow_answers'] as const;
export type LayoutCard = (typeof LAYOUT_CARDS)[number];

/** What the inbox opens on. 'default': the team default, else all chats. */
export const LAYOUT_STARTS = ['default', 'all', 'mine', 'view'] as const;
export type LayoutStart = (typeof LAYOUT_STARTS)[number];

export const MAX_LAYOUT_BYTES = 4096;

export interface InboxLayout {
  hidden_sections: LayoutSection[];
  /** Only the cards the member placed; the others follow in the standard order (cardOrder). */
  card_order: LayoutCard[];
  start: LayoutStart;
  /** The saved view the inbox opens on; only with start 'view'. The view may be gone: open the default then. */
  start_view_id: string | null;
  /** Single-key shortcuts (205); off until the member turns them on. */
  shortcuts: boolean;
}

/** The known names in the order given, each once; unknown ones are ignored. Null when it is not a list. */
function known<T extends string>(value: unknown, names: readonly T[]): T[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  return [...new Set(value.filter((name): name is T => (names as readonly unknown[]).includes(name)))];
}

/** The layout, or null for anything that is not one. Unknown keys, sections and cards are ignored; a missing key is its standard. */
export function parseInboxLayout(value: unknown): InboxLayout | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const hidden = known(input.hidden_sections, LAYOUT_SECTIONS);
  const cards = known(input.card_order, LAYOUT_CARDS);
  const start = input.start ?? 'default';
  const shortcuts = input.shortcuts ?? false;
  if (!hidden || !cards || !(LAYOUT_STARTS as readonly unknown[]).includes(start) || typeof shortcuts !== 'boolean') return null;
  if (start === 'view' && !isUuid(input.start_view_id)) return null;
  return {
    hidden_sections: hidden,
    card_order: cards,
    start: start as LayoutStart,
    start_view_id: start === 'view' ? (input.start_view_id as string).toLowerCase() : null,
    shortcuts,
  };
}

/** Every card in the member's order; cards they never placed (also new ones) go to the end. */
export function cardOrder(layout: InboxLayout | null): LayoutCard[] {
  return [...new Set([...(layout?.card_order ?? []), ...LAYOUT_CARDS])];
}
