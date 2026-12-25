import { getWorkerPrisma } from '@/lib/db/prisma';
import { ContractError } from '@/lib/data/contracts';

/** The worker credential can invoke only these fixed routing functions before
 * tenant resolution. Resolved domain reads still require a tenant transaction. */
export async function resolveWhatsAppAccount(
  phoneNumberId: string
): Promise<string | null> {
  if (!/^\d{1,32}$/.test(phoneNumberId))
    throw new ContractError('Invalid provider phone number ID');
  const rows = await getWorkerPrisma().$queryRawUnsafe<
    { account_id: string | null }[]
  >(
    'SELECT crm_resolve_whatsapp_account($1::text) AS account_id',
    phoneNumberId
  );
  return rows[0]?.account_id ?? null;
}
export async function resolveWabaAccount(
  wabaId: string
): Promise<string | null> {
  if (!/^\d{1,32}$/.test(wabaId))
    throw new ContractError('Invalid provider business account ID');
  const rows = await getWorkerPrisma().$queryRawUnsafe<
    { account_id: string | null }[]
  >('SELECT crm_resolve_waba_account($1::text) AS account_id', wabaId);
  return rows[0]?.account_id ?? null;
}
/** True when another workspace holds a connected number of this WABA (one WABA, one workspace). */
export async function wabaHeldElsewhere(
  wabaId: string,
  accountId: string
): Promise<boolean> {
  if (!/^\d{1,32}$/.test(wabaId))
    throw new ContractError('Invalid provider business account ID');
  const rows = await getWorkerPrisma().$queryRawUnsafe<{ held: boolean }[]>(
    'SELECT crm_waba_held_elsewhere($1::text, $2::uuid) AS held',
    wabaId,
    accountId
  );
  return rows[0]?.held === true;
}
/**
 * The whatsapp_config_waba_single_workspace trigger refused a write: another
 * workspace connected a number of the same WABA between the early check and
 * the save. Matched by the trigger's message, wherever Prisma puts it.
 */
export function isWabaHeldElsewhereError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof Error && /\bwaba_held_elsewhere\b/.test(e.message)) return true;
  }
  return false;
}
export type UnroutableReason = 'no_workspace' | 'no_number' | 'unhandled';
/**
 * Counts a signed webhook entry no workspace or number took (platform Health
 * console). Meta ids and enum names only; the database stores anything else as ''.
 */
export async function recordUnroutableWebhook(input: {
  field: string;
  entryId?: string | null;
  phoneNumberId?: string | null;
  event?: string | null;
  reason: UnroutableReason;
}): Promise<void> {
  await getWorkerPrisma().$executeRawUnsafe(
    'SELECT crm_record_unroutable_webhook($1::text, $2::text, $3::text, $4::text, $5::text)',
    String(input.field ?? '').slice(0, 64),
    String(input.entryId ?? '').slice(0, 32),
    String(input.phoneNumberId ?? '').slice(0, 32),
    String(input.event ?? '').slice(0, 64),
    input.reason
  );
}
export interface RoutedApiKey {
  id: string;
  account_id: string;
  scopes: string[];
  revoked_at: Date | null;
  expires_at: Date | null;
  created_by: string | null;
}
export async function resolveApiKey(
  keyHash: string
): Promise<RoutedApiKey | null> {
  if (!/^[a-f0-9]{64}$/i.test(keyHash))
    throw new ContractError('Invalid API key digest');
  const rows = await getWorkerPrisma().$queryRawUnsafe<RoutedApiKey[]>(
    'SELECT * FROM crm_resolve_api_key($1::text)',
    keyHash
  );
  return rows[0] ?? null;
}
/** v3.2-c: also finds a renewed key by its previous secret while that one still works. */
export interface RoutedApiKeyV2 extends RoutedApiKey {
  via_previous: boolean;
  previous_key_expires_at: Date | null;
}
export async function resolveApiKeyV2(
  keyHash: string
): Promise<RoutedApiKeyV2 | null> {
  if (!/^[a-f0-9]{64}$/i.test(keyHash))
    throw new ContractError('Invalid API key digest');
  const rows = await getWorkerPrisma().$queryRawUnsafe<RoutedApiKeyV2[]>(
    'SELECT * FROM crm_resolve_api_key_v2($1::text)',
    keyHash
  );
  return rows[0] ?? null;
}
/** v3.2-c: the key a short-lived token names. */
export async function resolveApiKeyById(
  id: string
): Promise<RoutedApiKey | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const rows = await getWorkerPrisma().$queryRawUnsafe<RoutedApiKey[]>(
    'SELECT * FROM crm_resolve_api_key_by_id($1::uuid)',
    id
  );
  return rows[0] ?? null;
}
export async function verifyWebhookTokenHash(
  tokenHash: string
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/i.test(tokenHash)) return false;
  const rows = await getWorkerPrisma().$queryRawUnsafe<{ valid: boolean }[]>(
    'SELECT crm_verify_webhook_token($1::text) AS valid',
    tokenHash
  );
  return rows[0]?.valid === true;
}
