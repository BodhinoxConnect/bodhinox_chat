import type { NudgeStatus } from './browse-reminder-config';

/**
 * Backlog 357: recommendations per customer. Everything of it is on only when PRODUCT_PICKS_ENABLED is exactly "true" (web and worker,
 * read at run time): the nightly count, the picks in the chat's side panel, the placeholders in flows and campaigns, and
 * the automatic message, which a workspace also has to turn on itself. Client-safe: no server imports.
 */
export function productPicksEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRODUCT_PICKS_ENABLED === 'true';
}

export const PICK_LIMITS = {
  /** Paid orders of this many days count, and a customer who neither bought nor looked in them gets no message. Views are kept 30 days. */
  windowDays: 180,
  /** Two products belong together from this many shared orders on. */
  minPairOrders: 3,
  /** An order with more different products than this says nothing about what belongs together (a wholesale order). */
  maxOrderProducts: 50,
  /** Kept per product, strongest first. */
  pairsPerProduct: 20,
  /** How many picks the side panel shows. */
  panel: 3,
  /** The workspace's local hour from which the nightly count runs. */
  countHour: 2,
  gapMin: 7, gapMax: 180, gapDefault: 30,
  /** No message this soon after an order: the parcel may still be on its way. */
  afterOrderDays: 7,
  /** Someone who was looked at and not messaged is looked at again after this many days. */
  retryDays: 7,
  /** People looked at per workspace and day. */
  perDay: 500,
  /** The workspace's local hours in which the daily scan runs. */
  fromHour: 10, untilHour: 20,
} as const;

/** Stand in a campaign's fixed text values for the person's own pick, until just before their message is sent. */
export const PICK_TOKEN = '{{product_pick}}';
export const PICK_LINK_TOKEN = '{{product_pick_link}}';

export const usesPickToken = (values: Iterable<string | null | undefined>): boolean =>
  [...values].some((v) => !!v && (v.includes(PICK_TOKEN) || v.includes(PICK_LINK_TOKEN)));
/** Fills both in one pass, so a product's name is never read as a placeholder. */
export const withPick = (value: string, pick: { name: string; url: string }): string =>
  value.replace(/\{\{product_pick(_link)?\}\}/g, (_, link?: string) => (link ? pick.url : pick.name));

/** Shown in the wizard's preview and sent by "Send test". */
export const SAMPLE_PICK = { name: 'Sample product', url: 'https://example.com/p/sample' } as const;
/** Stored on a person left out of a campaign because no product fits them; "Retry failed" looks again. */
export const NO_PICK_SKIP_MESSAGE = 'Skipped: no recommended product fits this person';

export interface ProductPick { id: string; name: string }

/** What an admin saves for the automatic message. */
export interface PickMessageInput { enabled: boolean; gap_days: number; template: { name: string; language: string } | null }

/** GET /api/commerce/marketing-settings/product-picks. With the switch off only `available: false`. */
export type PickMessageView = { available: false } | ({
  available: true;
  /** The saved template is an approved MARKETING one right now. */
  template_usable: boolean;
  /** A published shop: without one there is no link to send. */
  shop_open: boolean;
  /** The messages of the last 30 days, per status. */
  stats: { status: NudgeStatus; count: number }[];
} & PickMessageInput);
