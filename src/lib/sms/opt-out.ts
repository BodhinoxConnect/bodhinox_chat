// v2.3-b: the link by which a person stops promotional SMS (/u/<code>, at most one tap on a button). It works whatever the switches, the plan or
// a suspension say, and never expires. The code is the only credential and can do nothing but stop; it says nothing about the person.
import { randomInt } from 'node:crypto';
import { appOrigin } from '@/lib/auth/csrf';
import { getWorkerPrisma } from '@/lib/db/prisma';
import type { TenantTransaction } from '@/lib/db/tenant';
import { smsWorkerTx } from './connection';
import { recordSmsOptOut } from './consent';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CODE = /^[A-Za-z0-9]{10}$/;
const newCode = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** The person's stop link, made the first time. `tx`: a worker transaction. Two at the same moment may make two links; both work. */
export async function smsStopLink(tx: TenantTransaction, accountId: string, contactId: string): Promise<string> {
  const [found] = await tx.$queryRaw<{ code: string }[]>`SELECT code FROM sms_opt_out_links
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid ORDER BY created_at, id LIMIT 1`;
  const code = found?.code ?? newCode();
  if (!found) await tx.$executeRaw`INSERT INTO sms_opt_out_links(account_id, contact_id, code) VALUES(${accountId}::uuid, ${contactId}::uuid, ${code})`;
  return `${appOrigin()}/u/${code}`;
}

/** Stops promotional SMS for the person behind the code. A repeat or an unknown code changes nothing, and the caller is not told which it was;
 * throws when a known one could not be saved. */
export async function stopSmsByCode(code: string): Promise<void> {
  if (!CODE.test(code)) return;
  const [link] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM resolve_sms_opt_out(${code})`;
  if (!link) return;
  await smsWorkerTx(link.account_id, async (tx) => {
    const person = async () => (await tx.$queryRaw<{ contact_id: string }[]>`SELECT contact_id::text AS contact_id FROM sms_opt_out_links
      WHERE account_id=${link.account_id}::uuid AND code=${code}`)[0]?.contact_id ?? null;
    if (await recordSmsOptOut(tx, link.account_id, person, 'form'))
      await tx.$executeRaw`UPDATE sms_opt_out_links SET used_at=now() WHERE account_id=${link.account_id}::uuid AND code=${code}`;
  });
}
