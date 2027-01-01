// The request of POST /api/v1/broadcasts and its preview (backlog 290). The preview applies the rules of resolveApiRecipients without
// creating a contact, and prices the people with the campaign page's own estimate.
import { estimateAudienceCost } from '@/lib/analytics/campaign-cost';
import { pickBestPhoneMatch } from '@/lib/contacts/dedupe';
import { sendSuppression } from '@/lib/contacts/consent';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { DataClient } from '@/lib/data/types';
import {
  BroadcastError, checkBroadcast, type BroadcastRecipientInput, type CheckedBroadcast, type CreateBroadcastParams,
} from '@/lib/whatsapp/broadcast-core';
import { parseInternationalPhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { renderTemplateBody } from '@/lib/whatsapp/template-body';
import { templateParts, templateState } from './message-request';
import { badRequest } from './respond';

/** People left out that are listed by number; the counts hold all. */
const LEFT_OUT_LISTED = 100;

export function readBroadcastRequest(body: Record<string, unknown>): CreateBroadcastParams {
  if (body.phone_number_id !== undefined && body.phone_number_id !== null && typeof body.phone_number_id !== 'string')
    throw badRequest("'phone_number_id' must be a string");
  const recipients: unknown[] = Array.isArray(body.recipients) ? body.recipients : [];
  return {
    name: typeof body.name === 'string' ? body.name : null,
    templateName: typeof body.template_name === 'string' ? body.template_name : '',
    templateLanguage: typeof body.template_language === 'string' ? body.template_language : null,
    phoneNumberId: typeof body.phone_number_id === 'string' && body.phone_number_id.trim() ? body.phone_number_id.trim() : null,
    recipients: (recipients as ({ to?: unknown; params?: unknown } | null)[]).map((r) => ({
      to: typeof r?.to === 'string' ? r.to : '',
      params: Array.isArray(r?.params) ? r.params : undefined,
    })),
  };
}

/** What the confirmation of a campaign is bound to: the template, the number, and each person with their values, in order. */
export const broadcastState = (checked: CheckedBroadcast, people: { phone: string; params: string[] }[]) => ({
  number: checked.config.id, template: templateState(checked.templateRow), language: checked.language,
  people: people.map(({ phone, params }) => [phone, params]),
});

type Reason = 'invalid_number' | 'duplicate' | 'opted_out_or_blocked';
interface Row { id: string; phone: string; phone_normalized: string; opted_out_at: string | null; blocked_at: string | null; archived_at: string | null }

/** resolveApiRecipients without its writes: a number nobody has yet counts as the contact the send would create. */
async function sortRecipients(tx: TenantTransaction, accountId: string, recipients: BroadcastRecipientInput[]) {
  const parsed = recipients.map((r) => ({ to: r.to, phone: parseInternationalPhone(r.to), params: (r.params ?? []).filter((p): p is string => typeof p === 'string') }));
  const wanted = [...new Set(parsed.flatMap(({ phone }) => (phone ? phoneVariants(phone) : [])))];
  const rows = await tx.$queryRaw<Row[]>`
    SELECT id::text AS id, phone, phone_normalized, opted_out_at::text AS opted_out_at, blocked_at::text AS blocked_at, archived_at::text AS archived_at
    FROM contacts WHERE account_id=${accountId}::uuid AND phone_normalized = ANY(${wanted}::text[])`;
  const byPhone = new Map<string, Row[]>();
  const add = (row: Row) => byPhone.set(row.phone_normalized, [...(byPhone.get(row.phone_normalized) ?? []), row]);
  rows.forEach(add);
  const seen = new Set<string>();
  const people: { contactId: string; phone: string; params: string[] }[] = [];
  const leftOut: { to: string; reason: Reason }[] = [];
  for (const { to, phone, params } of parsed) {
    if (!phone) { leftOut.push({ to: to.slice(0, 40), reason: 'invalid_number' }); continue; }
    let contact = pickBestPhoneMatch(phoneVariants(phone).flatMap((variant) => byPhone.get(variant) ?? []), phone);
    if (!contact) {
      contact = { id: `new:${phone}`, phone, phone_normalized: phone, opted_out_at: null, blocked_at: null, archived_at: null };
      add(contact);
    }
    if (seen.has(contact.id)) { leftOut.push({ to, reason: 'duplicate' }); continue; }
    seen.add(contact.id);
    if (sendSuppression(contact) || contact.archived_at) leftOut.push({ to, reason: 'opted_out_or_blocked' });
    else people.push({ contactId: contact.id, phone, params });
  }
  return { people, leftOut };
}

/** The same people inside the transaction that queues the campaign, with a contact made for each new number: a refusal leaves none behind. */
export async function settleRecipients(tx: TenantTransaction, accountId: string, auditUserId: string, recipients: BroadcastRecipientInput[]) {
  const first = await sortRecipients(tx, accountId, recipients);
  const fresh = first.people.filter(({ contactId }) => contactId.startsWith('new:')).map(({ phone }) => phone).sort();
  if (!fresh.length) return first;
  // In one order for every campaign, so that two with the same new people wait for each other and never deadlock.
  // One made by someone else meanwhile is waited for and read below, with what it says about consent.
  await tx.$executeRaw`INSERT INTO contacts(account_id, user_id, phone, name)
    SELECT ${accountId}::uuid, ${auditUserId}::uuid, p, p FROM unnest(${fresh}::text[]) p ON CONFLICT DO NOTHING`;
  return sortRecipients(tx, accountId, recipients);
}

/** Backlog 290. Throws BroadcastError as the send would. Writes nothing. */
export async function previewBroadcast(ctx: { db: DataClient; accountId: string }, params: CreateBroadcastParams) {
  const checked = await checkBroadcast(ctx.db, ctx.accountId, params);
  const { people, leftOut } = await withTenant({ accountId: ctx.accountId, role: 'owner' }, (tx) => sortRecipients(tx, ctx.accountId, params.recipients), getWorkerPrisma());
  if (!people.length) throw new BroadcastError('bad_request', 'Nobody is left to send to: every number is invalid, opted out, blocked or archived', 400);
  const template = checked.templateRow;
  const cost = template && await estimateAudienceCost({ accountId: ctx.accountId, role: 'owner' },
    { templateId: template.id, audience: { type: 'csv', csvContacts: people.map(({ phone }) => ({ phone })) } });
  const counts = { invalid_number: 0, duplicate: 0, opted_out_or_blocked: 0 };
  for (const { reason } of leftOut) counts[reason] += 1;
  return {
    state: broadcastState(checked, people),
    preview: {
      name: params.name ?? null,
      from_phone_number_id: checked.config.phone_number_id,
      template: { name: params.templateName, language: checked.language, category: template?.category ?? null, ...templateParts(template) },
      // As the first person gets it.
      example_text: template?.body_text ? renderTemplateBody(template.body_text, people[0].params) : null,
      people: people.length,
      left_out: { total: leftOut.length, ...counts, listed: leftOut.slice(0, LEFT_OUT_LISTED) },
      // An estimate from the rate card, as on the campaign page; null without a price in this currency or a local copy of the template.
      estimated_cost: cost?.currency ? { currency: cost.currency, amount_minor: cost.total, people_without_price: cost.missingCountries.reduce((n, c) => n + c.recipients, 0) } : null,
    },
  };
}
