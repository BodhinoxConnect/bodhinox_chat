// The demo workspace (accounts.is_demo). Server only.
//
// A demo workspace can never message a real person: it cannot connect a
// WhatsApp number (manual or Embedded Signup), Instagram or Meta Ads (the
// connect routes answer 403 'demo_workspace' before any provider call), and
// every send gate refuses it (src/lib/billing/suspension.ts for automatic
// sends, manualReplyBlockIn for manual ones). Its sample data is written
// by the worker job 'platform.demo_seed' (queued by crm_platform_demo_create /
// _reset), which re-checks is_demo under a row lock and only ever writes the
// rows of src/lib/platform/demo-data.ts, by their fixed ids. A reset also
// deletes the simulated replies (storeDemoReply); it deletes nothing else.
//
// The one exception to "never sends" is cosmetic: a manual text reply typed in
// the inbox is stored as a sent message (storeDemoReply) so the thread shows it,
// without any provider, number, window check or outbound intent.

import { NextResponse } from 'next/server';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { DEMO_TABLES, demoRows } from './demo-data';

export const DEMO_SEED_JOB = 'platform.demo_seed';
export const DEMO_WORKSPACE_CODE = 'demo_workspace';

/** Whether the workspace is the demo workspace, in the caller's tenant transaction. */
export async function isDemoWorkspaceIn(tx: TenantTransaction, accountId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ is_demo: boolean }[]>`SELECT is_demo FROM accounts WHERE id=${accountId}::uuid`;
  return rows[0]?.is_demo === true;
}

export async function isDemoWorkspace(tenant: TenantContext): Promise<boolean> {
  return withTenant(tenant, (tx) => isDemoWorkspaceIn(tx, tenant.accountId));
}

/** 403 for a channel connection attempted in the demo workspace. */
export function demoWorkspaceResponse(): NextResponse {
  return NextResponse.json({ error: getT('Validation.demo')('noConnect'), code: DEMO_WORKSPACE_CODE },
    { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
}

/** 403 for a send refused because this is the demo workspace (body shape of the inbox send route). */
export function demoNotSentResponse(): NextResponse {
  return NextResponse.json({ error: getT('Validation.demo')('notSent'), code: DEMO_WORKSPACE_CODE }, { status: 403 });
}

/**
 * The console's demo create / reset body { reason }: the trimmed reason (10..500 characters; the database repeats the
 * check), or the 400 to answer: 'invalid' for any other shape, 'reason_required' for a missing or short reason.
 */
export function demoReason(body: unknown): string | NextResponse {
  const headers = { 'Cache-Control': 'no-store' };
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'reason'))
    return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers });
  const raw = (body as { reason?: unknown }).reason;
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason.length < 10 || reason.length > 500)
    return NextResponse.json({ error: 'reason_required', code: 'reason_required' }, { status: 400, headers });
  return reason;
}

/** messages.interactive_payload of a simulated demo reply (text bubbles do not render the payload). */
export const DEMO_SIMULATED_MARK = { demo_simulated: true } as const;

/**
 * The demo workspace's manual text reply: stored as a sent agent message so the thread shows it, and
 * never sent. No number, 24-hour window, outbound intent or provider is involved. is_demo is re-read
 * in the transaction that writes (a workspace that is not the demo workspace throws before any write).
 * The conversation's last-message fields change as a real send changes them. Null when the
 * conversation is not a WhatsApp conversation of this workspace.
 */
export async function storeDemoReply(
  member: TenantContext & { userId: string },
  args: { conversationId: string; text: string; replyToMessageId: string | null },
): Promise<{ messageId: string } | null> {
  const accountId = member.accountId;
  return withTenant(member, async (tx) => {
    if (!(await isDemoWorkspaceIn(tx, accountId))) throw new Error('Not the demo workspace');
    const conversation = await tx.conversations.findFirst({
      where: { id: args.conversationId, account_id: accountId, channel: 'whatsapp' }, select: { id: true } });
    if (!conversation) return null;
    const replyTo = args.replyToMessageId ? await tx.messages.findFirst({
      where: { id: args.replyToMessageId, account_id: accountId, conversation_id: conversation.id }, select: { id: true } }) : null;
    const message = await tx.messages.create({
      data: { account_id: accountId, conversation_id: conversation.id, sender_type: 'agent', sender_id: member.userId,
        content_type: 'text', content_text: args.text, message_id: null, status: 'sent',
        reply_to_message_id: replyTo?.id ?? null, interactive_payload: DEMO_SIMULATED_MARK },
      select: { id: true },
    });
    const now = new Date();
    await tx.conversations.updateMany({ where: { id: conversation.id, account_id: accountId },
      data: { last_message_text: args.text, last_message_at: now, updated_at: now } });
    return { messageId: message.id };
  });
}

const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,189}$/;
const COUNTED: [string, string][] = [['contacts', 'contacts'], ['conversations', 'conversations'], ['messages', 'messages'],
  ['campaigns', 'broadcasts'], ['deals', 'deals'], ['products', 'shop_products'], ['orders', 'orders']];

/**
 * Writes the sample rows by their fixed ids. 'seed' leaves a row that is already there as it is
 * (idempotent); 'reset' puts every sample row back to its seeded content, re-creating deleted ones.
 * The worker role may not delete products, variants or orders, so a reset rewrites instead of
 * deleting; rows a visitor added stay. The update is limited to this workspace's own row.
 */
async function writeSampleRows(tx: TenantTransaction, rows: ReturnType<typeof demoRows>, reset: boolean): Promise<void> {
  for (const table of DEMO_TABLES) {
    const list = rows[table];
    if (!list.length) continue;
    const keys = Object.keys(list[0]);
    const columns = keys.join(',');
    const updated = keys.filter((k) => k !== 'id' && k !== 'account_id');
    const onConflict = reset
      ? `ON CONFLICT (id) DO UPDATE SET (${updated.join(',')}) = ROW(${updated.map((k) => `EXCLUDED.${k}`).join(',')})
         WHERE ${table}.account_id = EXCLUDED.account_id`
      : 'ON CONFLICT DO NOTHING';
    await tx.$executeRawUnsafe(`INSERT INTO ${table} (${columns})
      SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) ${onConflict}`, JSON.stringify(list));
  }
}

/**
 * The 'platform.demo_seed' job: mode 'seed' adds the sample data, 'reset' puts it back as seeded.
 * One transaction on the worker role in the workspace's tenant scope; nothing happens unless
 * the account is still the demo workspace when its row is locked. Ends with a 'demo.seeded' platform
 * audit row carrying the row counts (what the console's Demo page shows).
 */
export async function runDemoSeed(accountId: string, payload: Record<string, unknown>): Promise<'seeded' | 'reset' | 'not_demo'> {
  if (payload.mode !== 'seed' && payload.mode !== 'reset') throw new Error('Invalid demo seed mode');
  const mode = payload.mode;
  const by = typeof payload.by === 'string' && EMAIL.test(payload.by) ? payload.by : 'system@bodhinox.invalid';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [account] = await tx.$queryRaw<{ is_demo: boolean; owner_user_id: string }[]>`
      SELECT is_demo, owner_user_id::text AS owner_user_id FROM accounts WHERE id=${accountId}::uuid FOR UPDATE`;
    if (account?.is_demo !== true) return 'not_demo';
    // A reset takes the chats back to their seeded state: simulated replies go (seeded rows are rewritten below).
    if (mode === 'reset') await tx.$executeRaw`DELETE FROM messages
      WHERE account_id=${accountId}::uuid AND interactive_payload @> ${JSON.stringify(DEMO_SIMULATED_MARK)}::jsonb`;
    await writeSampleRows(tx, demoRows(accountId, account.owner_user_id, new Date()), mode === 'reset');
    const [counted] = await tx.$queryRawUnsafe<Record<string, bigint>[]>(`SELECT ${COUNTED
      .map(([key, table]) => `(SELECT count(*) FROM ${table} WHERE account_id=$1::uuid) AS ${key}`).join(', ')}`, accountId);
    const counts = Object.fromEntries(Object.entries(counted).map(([k, v]) => [k, Number(v)]));
    await tx.$queryRaw`SELECT crm_platform_audit(${by}, 'demo.seeded', ${accountId}::uuid, ${accountId}, NULL,
      ${JSON.stringify({ mode, counts })}::jsonb)`;
    return mode === 'reset' ? 'reset' : 'seeded';
  }, getWorkerPrisma());
}
