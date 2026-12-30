// Device and country of campaign clicks (backlog 313 a): numbers per campaign and version. No person is stored; the numbers of a
// campaign with very few taps can still point to one, so they are only ever shown folded (foldSmallGroups), by the server.
import type { Device } from '@/lib/chat-links/config';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { errorCode } from './failed-tags';

/**
 * CLICK_DETAILS_ENABLED: exactly "true". Read on the web service (/r/<token> runs there), and on both for the source of a checkout
 * link (commerce/checkout-links.ts). Off: clicks are counted as before, robots and link checks included, and neither device,
 * country, source nor first load is stored.
 */
export function clickDetailsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CLICK_DETAILS_ENABLED === 'true';
}

/** Worked out in memory from the request; the browser text and the address are never stored or logged. */
export interface ClickPlace { device: Exclude<Device, 'bot'>; country: string | null }

interface Taps extends ClickPlace { accountId: string; broadcastId: string; variantId: string | null; people: number }

/** All taps of a campaign add to the same few rows. The worker pool is shared, so at most this many connections wait for them. */
const WRITERS = 2;
export const MAX_WAITING = 500;

/** Taps not written yet, added up per row; so a busy campaign is one entry, not one per person. */
const waiting = new Map<string, Taps>();
let writers = 0;
let dropping = false;

/**
 * Adds one person. For a recipient's first click only: the caller knows which one that is. Never waits and never throws: the
 * numbers are written after the answer. With MAX_WAITING rows waiting, taps for a further row are left out (one log line per burst).
 */
export function countClickPlace(click: { accountId: string; broadcastId: string; variantId: string | null }, place: ClickPlace): void {
  const key = [click.accountId, click.broadcastId, click.variantId, place.device, place.country].join();
  const same = waiting.get(key);
  if (same) same.people += 1;
  else if (waiting.size < MAX_WAITING) waiting.set(key, { ...click, ...place, people: 1 });
  else {
    if (!dropping) console.error('[click] device and country not counted', { category: 'busy' });
    dropping = true;
    return;
  }
  if (writers < WRITERS) void write();
}

async function write(): Promise<void> {
  writers += 1;
  for (let next = waiting.entries().next(); !next.done; next = waiting.entries().next()) {
    const [key, taps] = next.value;
    waiting.delete(key);
    try {
      await withTenant({ accountId: taps.accountId, role: 'owner' }, async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
        await tx.$executeRaw`INSERT INTO broadcast_click_places(account_id,broadcast_id,variant_id,device,country,people)
          VALUES(${taps.accountId}::uuid,${taps.broadcastId}::uuid,${taps.variantId}::uuid,${taps.device},${taps.country},${taps.people})
          ON CONFLICT (account_id,broadcast_id,variant_id,device,country) DO UPDATE SET people=broadcast_click_places.people+excluded.people`;
      }, getWorkerPrisma(), { timeoutMs: 5_000 });
    } catch (error) {
      console.error('[click] device and country not counted', { category: error instanceof Error ? error.name : 'Error', code: errorCode(error), people: taps.people });
    }
  }
  writers -= 1;
  dropping = false;
}

/** A line with fewer people is never shown on its own. */
export const CLICK_GROUP_MIN = 5;

/**
 * Adds up lines with the same key (a device, or a country) and puts those with fewer than CLICK_GROUP_MIN people into "other".
 * "other" itself can still hold fewer than 5 people: it says only that they are in none of the lines shown. Added up on the
 * server: the app role cannot read the table.
 */
export function foldSmallGroups(lines: readonly { key: string; people: number }[]): Map<string, number> {
  const sums = new Map<string, number>(), shown = new Map<string, number>();
  for (const { key, people } of lines) sums.set(key, (sums.get(key) ?? 0) + people);
  for (const [key, people] of sums) {
    const name = people < CLICK_GROUP_MIN ? 'other' : key;
    shown.set(name, (shown.get(name) ?? 0) + people);
  }
  return shown;
}

/** One line of the campaign page: a device or country, "other", or null for clicks without one (from before the switch, or no country header). */
export interface PlaceLine { key: string | null; people: number }

/** The lines of one list, largest first, "other" and not known last; they add up to `clicked`. Empty when no device or country is large enough to be named. */
export function placeLines(lines: readonly PlaceLine[], clicked: number): PlaceLine[] {
  const known = lines.filter((line): line is { key: string; people: number } => line.key !== null);
  const shown = foldSmallGroups(known);
  const other = shown.get('other') ?? 0;
  shown.delete('other');
  if (!shown.size) return [];
  const unknown = clicked - known.reduce((total, line) => total + line.people, 0);
  return [
    ...[...shown].map(([key, people]) => ({ key, people })).sort((a, b) => b.people - a.people),
    ...(other ? [{ key: 'other', people: other }] : []),
    ...(unknown > 0 ? [{ key: null, people: unknown }] : []),
  ];
}
