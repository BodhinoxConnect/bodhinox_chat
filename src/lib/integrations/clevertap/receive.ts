// Backlog 276: what CleverTap's webhook campaigns do here. The route checks the secret and calls receiveClevertapPost, which commits one receipt
// and one job per person before CleverTap gets its 200; the job clevertap.receive then works on one person.
//
// Only people who already are contacts of this workspace: nobody is created, and an unknown person is a skipped receipt. A webhook fills in a
// missing name or email, never replaces one. It never opts anybody in; an opt-out is taken over only when the admin chose so. A tag and a flow are named in the
// campaign's key-value pairs (bodhinox_tag, bodhinox_flow) and must exist here. Nothing of the body but the mapped values is stored, and
// nothing of it is logged.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { startedRunStatus } from '@/lib/api/v1/start-flow';
import { addTag } from '@/lib/actions/tags';
import { planIncludes } from '@/lib/billing/feature-gate';
import { setConsentSource } from '@/lib/contacts/consent-events';
import { findExistingContact } from '@/lib/contacts/dedupe';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { planHookAction } from '@/lib/integrations/incoming-hooks/job';
import { normaliseHookPhone, readPath } from '@/lib/integrations/incoming-hooks/mapping';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { isFormEmail } from '@/lib/web-forms/answers';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { CLEVERTAP_RECEIPT_REASONS, CLEVERTAP_RECEIVE_JOB, clevertapEnabled, HOOK_MAX_PROFILES, HOOK_REPEAT_HOURS, type ClevertapReceiptReason } from './config';
import { clevertapTx, hashHookSecret } from './connection';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace of a webhook address when the secret is its own, else null. The same work and the same answer for both mistakes. */
export async function resolveClevertapHook(key: string, secret: string): Promise<string | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ account_id: string; secret_hash: string }[]>`
    SELECT account_id::text AS account_id, secret_hash FROM clevertap_hook(${key})`;
  const given = Buffer.from(hashHookSecret(secret), 'hex'), stored = Buffer.from(row?.secret_hash ?? '0'.repeat(64), 'hex');
  return timingSafeEqual(given, stored) && row ? row.account_id : null;
}

/** The mapped values of one person: all that is stored of a call, until the receipt settles. */
export interface ClevertapPerson {
  contactId: string | null; phone: string | null; name: string | null; email: string | null; optOut: boolean; tag: string | null; flow: string | null;
}
type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const no = (v: string | null) => v !== null && ['false', 'no', '0', 'unsubscribed'].includes(v.toLowerCase());

/** CleverTap's own pages show the same call with small and with capital first letters, and one person without a list. Null: not such a call. */
export function readClevertapCall(body: unknown): { test: boolean; people: { key: string; person: ClevertapPerson }[] } | null {
  const call = object(body);
  const list = Array.isArray(call.profiles) ? call.profiles : call.profiles && typeof call.profiles === 'object' ? [call.profiles] : null;
  if (!list || list.length > HOOK_MAX_PROFILES) return null;
  const shared = object(call.key_values);
  const seen = new Map<string, { key: string; person: ClevertapPerson }>();
  for (const raw of list) {
    const item = object(raw);
    const read = (max: number, ...paths: string[]) => paths.map((p) => readPath(item, p, max)).find((v) => v !== null) ?? null;
    const ids = [item.identity, item.Identity, ...(Array.isArray(item.all_identities) ? item.all_identities.slice(0, 50) : [])];
    const pair = (name: string) => read(200, `key_values.${name}`) ?? readPath(shared, name, 200);
    const email = read(320, 'email', 'Email');
    const person: ClevertapPerson = {
      contactId: ids.find((v): v is string => typeof v === 'string' && UUID.test(v))?.toLowerCase() ?? null,
      phone: normaliseHookPhone(read(40, 'phone', 'Phone'), null),
      name: read(200, 'name', 'Name'), email: isFormEmail(email) ? email.trim() : null,
      optOut: no(read(20, 'systemProfileData.whatsappSubscription', 'SystemProfileData.whatsappSubscription')),
      tag: pair('bodhinox_tag'), flow: pair('bodhinox_flow'),
    };
    const key = createHash('sha256').update(JSON.stringify([call.targetId ?? null, shared, item])).digest('hex');
    seen.set(key, { key, person });
  }
  return { test: call.is_test === true, people: [...seen.values()] };
}

/**
 * Records a call: one receipt and one job per person, committed together. The same person in the same call again within a day changes
 * nothing; after that it is a new one. Returns how many are new.
 */
export async function receiveClevertapPost(accountId: string, people: { key: string; person: ClevertapPerson }[]): Promise<number> {
  assertLiveEffects('job');
  return clevertapTx(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE clevertap_connections SET last_received_at=now() WHERE account_id=${accountId}::uuid`;
    if (!people.length) return 0;
    // In one order, so two repeats of a call at the same time wait for each other instead of locking up.
    const sorted = [...people].sort((a, b) => (a.key < b.key ? -1 : 1));
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO clevertap_receipts AS r(id, account_id, dedupe_key, fields)
      SELECT n.id, ${accountId}::uuid, n.key, n.fields::jsonb
      FROM unnest(${sorted.map(() => randomUUID())}::uuid[], ${sorted.map((p) => p.key)}::text[], ${sorted.map((p) => JSON.stringify(p.person))}::text[]) AS n(id, key, fields)
      ON CONFLICT (account_id, dedupe_key) DO UPDATE SET id=EXCLUDED.id, status='received', reason=NULL, fields=EXCLUDED.fields, received_at=now(), settled_at=NULL
        WHERE r.received_at < now() - make_interval(hours => ${HOOK_REPEAT_HOURS}::int)
      RETURNING r.id::text AS id`;
    if (rows.length) await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
      SELECT ${CLEVERTAP_RECEIVE_JOB}, ${accountId}::uuid, jsonb_build_object('receiptId', id), 'clevertap-in:' || id, 5
      FROM unnest(${rows.map((r) => r.id)}::text[]) AS id ON CONFLICT (dedupe_key) DO NOTHING`;
    return rows.length;
  });
}

const settle = (accountId: string, id: string, status: 'done' | 'skipped' | 'failed', reason: ClevertapReceiptReason | null) =>
  clevertapTx(accountId, (tx) => tx.$executeRaw`UPDATE clevertap_receipts SET status=${status}, reason=${reason}, fields=NULL, settled_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='received'`);

interface ContactRow { id: string; phone: string; blocked_at: Date | null; opted_out_at: Date | null; opted_in_at: Date | null }
async function findContact(accountId: string, person: ClevertapPerson): Promise<ContactRow | null> {
  const read = (id: string) => clevertapTx(accountId, (tx) => tx.$queryRaw<ContactRow[]>`SELECT id::text AS id, phone, blocked_at, opted_out_at, opted_in_at
    FROM contacts WHERE account_id=${accountId}::uuid AND id=${id}::uuid`);
  const [own] = person.contactId ? await read(person.contactId) : [];
  if (own || !person.phone) return own ?? null;
  const found = await findExistingContact(createAdminClient({ accountId, role: 'owner' }), accountId, person.phone);
  return found ? (await read(found.id))[0] ?? null : null;
}

/** The job: one person of one call. A settled receipt is a no-op; the flow start is found again by the receipt's id. */
export async function handleClevertapReceive(accountId: string, payload: Record<string, unknown>, lastAttempt = false): Promise<void> {
  const id = payload.receiptId;
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid clevertap.receive contract');
  try {
    const outcome = await run(accountId, id);
    if (outcome) await settle(accountId, id, outcome === 'done' ? 'done' : 'skipped', outcome === 'done' ? null : outcome);
  } catch (error) {
    if (lastAttempt) await settle(accountId, id, 'failed', 'internal_error');
    throw error;
  }
}

async function run(accountId: string, receiptId: string): Promise<'done' | ClevertapReceiptReason | null> {
  const [receipt] = await clevertapTx(accountId, (tx) => tx.$queryRaw<{ status: string; fields: ClevertapPerson | null; take_opt_outs: boolean }[]>`
    SELECT r.status, r.fields, c.take_opt_outs FROM clevertap_receipts r JOIN clevertap_connections c ON c.account_id=r.account_id
    WHERE r.account_id=${accountId}::uuid AND r.id=${receiptId}::uuid`);
  if (!receipt || receipt.status !== 'received') return null;
  if (!clevertapEnabled()) return 'switched_off';
  // The same plan feature as the other addresses that start something from outside (incoming webhook links).
  if (!(await planIncludes(accountId, 'api_access'))) return 'plan_locked';
  const person = receipt.fields;
  if (!person) return 'values_expired';
  const contact = await findContact(accountId, person);
  if (!contact) return 'contact_unknown';

  const takeOptOut = person.optOut && receipt.take_opt_outs;
  await clevertapTx(accountId, async (tx) => {
    if (person.name) await tx.$executeRaw`UPDATE contacts SET name=${person.name}, updated_at=now() WHERE account_id=${accountId}::uuid AND id=${contact.id}::uuid
      AND (COALESCE(btrim(name),'')='' OR ltrim(btrim(name),'+')=phone_normalized)`;
    if (person.email) await tx.$executeRaw`UPDATE contacts SET email=${person.email}, updated_at=now() WHERE account_id=${accountId}::uuid AND id=${contact.id}::uuid
      AND COALESCE(btrim(email),'')=''`;
    if (takeOptOut) {
      await setConsentSource(tx, 'api');
      await tx.$executeRaw`UPDATE contacts SET opted_out_at=now(), opt_out_source='api', updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${contact.id}::uuid AND opted_out_at IS NULL`;
    }
  });

  const db = createAdminClient({ accountId, role: 'owner' });
  let missing: ClevertapReceiptReason | null = null;
  if (person.tag) {
    const [tag] = await clevertapTx(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM tags
      WHERE account_id=${accountId}::uuid AND lower(btrim(name))=lower(${person.tag}) ORDER BY created_at, id LIMIT 1`);
    if (tag) await addTag({ db, accountId, contactId: contact.id, tagId: tag.id });
    else missing = 'tag_unknown';
  }
  if (!person.flow) return missing ?? 'done';

  // Exactly one active flow of that name: with two, nobody can tell which one was meant.
  const flows = await clevertapTx(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM flows
    WHERE account_id=${accountId}::uuid AND status='active' AND lower(btrim(name))=lower(${person.flow}) LIMIT 2`);
  if (flows.length !== 1) return 'flow_unavailable';
  // Suspension, blocked, opted out, the flow's channel and the number: the same checks as an incoming webhook link.
  const plan = await planHookAction(accountId, { action: 'start_flow', flow_id: flows[0].id, template_name: null, template_language: null, whatsapp_config_id: null },
    { ...contact, opted_out_at: contact.opted_out_at ?? (takeOptOut ? new Date() : null) }, null);
  if (plan.kind === 'stop') return (CLEVERTAP_RECEIPT_REASONS as readonly string[]).includes(plan.reason) ? plan.reason as ClevertapReceiptReason : 'flow_unavailable';
  if (plan.kind !== 'flow') return 'flow_unavailable';

  let conversationId: string;
  try {
    ({ conversationId } = await resolveConversationByPhone(db, accountId, `+${normalizePhone(contact.phone)}`, null, { whatsappConfigId: plan.configId }));
  } catch (error) {
    if (error instanceof SendMessageError && error.code !== 'db_error') return 'number_unavailable';
    throw error;
  }
  if (await botRepliesPaused(accountId, conversationId)) return 'bot_paused';
  const startId = `clevertap-start:${receiptId}`;
  const earlier = await startedRunStatus(accountId, contact.id, plan.flowId, startId);
  if (earlier) return earlier === 'failed' ? 'flow_unavailable' : missing ?? 'done';
  // Imported lazily: the engine's module graph is large.
  const { startFlowById } = await import('@/lib/flows/engine');
  const { outcome } = await startFlowById({
    accountId, userId: plan.userId, contactId: contact.id, conversationId, flowId: plan.flowId, entryLimit: true,
    message: { kind: 'text', text: '', meta_message_id: startId },
  });
  if (outcome === 'started') return missing ?? 'done';
  return outcome === 'conflict' ? 'flow_busy' : outcome === 'held' ? 'flow_entry_limit' : 'flow_unavailable';
}
