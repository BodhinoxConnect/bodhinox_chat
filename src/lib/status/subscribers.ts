/**
 * Email subscriptions to the status page (v1.4-n), as the anonymous routes use them. Every call goes through a database
 * function that never says whether an address is known; the confirmation email is queued in the same transaction.
 */
import { getPrisma } from '@/lib/db/prisma';
import { isAppLocale, type AppLocale } from '@/lib/i18n/locales';

/** ASCII only, so the address is the same in lower case here and in the database. */
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;

export interface SubscribeInput { email: string; locale: AppLocale; trap: boolean }

/** { email, locale?, website? }, or null for an address that cannot be one. `website` is a hidden field only robots fill in. */
export function parseSubscribeInput(body: Record<string, unknown> | null): SubscribeInput | null {
  if (!body || typeof body.email !== 'string') return null;
  const email = body.email.trim().toLowerCase();
  if (email.length > 254 || !ADDRESS.test(email)) return null;
  return { email, locale: isAppLocale(body.locale) ? body.locale : 'en', trap: body.website !== undefined && body.website !== '' };
}

/**
 * The inbox an address reaches, for the per-address limit only: "+tags" are dropped, and dots for Gmail, so one person cannot be
 * sent many confirmation emails through many spellings of one address.
 */
export function mailboxKey(email: string): string {
  const at = email.lastIndexOf('@');
  const domain = email.slice(at + 1) === 'googlemail.com' ? 'gmail.com' : email.slice(at + 1);
  const name = email.slice(0, at).split('+')[0] || email.slice(0, at);
  return `${domain === 'gmail.com' ? name.replaceAll('.', '') : name}@${domain}`;
}

export async function subscribe(input: Pick<SubscribeInput, 'email' | 'locale'>): Promise<void> {
  await getPrisma().$executeRaw`SELECT status_subscribe(${input.email}::text, ${input.locale}::text)`;
}
/** False when the subscription no longer exists (never confirmed in a week, or unsubscribed since). */
export async function confirm(id: string): Promise<boolean> {
  const [row] = await getPrisma().$queryRaw<{ ok: boolean }[]>`SELECT status_confirm(${id}::uuid) AS ok`;
  return row?.ok === true;
}
export async function unsubscribe(id: string): Promise<void> {
  await getPrisma().$executeRaw`SELECT status_unsubscribe(${id}::uuid)`;
}
