// Device and country of campaign clicks (backlog 313 a): anonymous numbers per campaign and version, never per person.
import type { Device } from '@/lib/chat-links/config';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';

/**
 * CLICK_DETAILS_ENABLED, read on the web service (/r/<token> runs there): exactly "true". Off: clicks are counted as before,
 * robots and link checks included, and neither device nor country is stored.
 */
export function clickDetailsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CLICK_DETAILS_ENABLED === 'true';
}

/** Worked out in memory from the request; the browser text and the address are never stored or logged. */
export interface ClickPlace { device: Exclude<Device, 'bot'>; country: string | null }

/** Adds one person. For a recipient's first click only: the caller knows which one that is. */
export async function countClickPlace(click: { accountId: string; broadcastId: string; variantId: string | null }, place: ClickPlace): Promise<void> {
  await withTenant({ accountId: click.accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    INSERT INTO broadcast_click_places(account_id,broadcast_id,variant_id,device,country)
    VALUES(${click.accountId}::uuid,${click.broadcastId}::uuid,${click.variantId}::uuid,${place.device},${place.country})
    ON CONFLICT (account_id,broadcast_id,variant_id,device,country) DO UPDATE SET people=broadcast_click_places.people+1`,
  getWorkerPrisma(), { timeoutMs: 5_000 });
}

/** A line with fewer people is never shown on its own. */
export const CLICK_GROUP_MIN = 5;

/** Adds up lines with the same key (a device, or a country) and puts those with fewer than CLICK_GROUP_MIN people into "other". */
export function foldSmallGroups(lines: readonly { key: string; people: number }[]): Map<string, number> {
  const sums = new Map<string, number>(), shown = new Map<string, number>();
  for (const { key, people } of lines) sums.set(key, (sums.get(key) ?? 0) + people);
  for (const [key, people] of sums) {
    const name = people < CLICK_GROUP_MIN ? 'other' : key;
    shown.set(name, (shown.get(name) ?? 0) + people);
  }
  return shown;
}
