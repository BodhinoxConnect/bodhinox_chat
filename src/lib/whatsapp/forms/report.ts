// Backlog 180: how one WhatsApp form did in a period (GET /api/whatsapp/forms/[id]/report, behind FORM_REPORTS_ENABLED).
//
// The forms counted are those sent in the period whose message WhatsApp accepted (linkFormSends in send.ts); what happened to
// them is counted until now. One form sent twice to a person is two sends; the people are counted apart. A send whose message is
// not known is never part of a figure: `unlinked` says how many there are.
//
// Where people stop: WhatsApp reports that a message was delivered and read, not that a form was opened or closed. Only a form that
// checks its answers on our server (uses_endpoint) sends each screen as it is answered, so only there the screens are known, and
// only a screen with an answer that is always stored (a required question or an opt-in): the others are `null`, not zero.
//
// Counts only, never answers or names. A member who may see only some chats gets the forms of those chats (`limited`).
import { Prisma } from '@prisma/client';

import type { AnalyticsRange } from '@/lib/analytics/range';
import { withoutJit } from '@/lib/analytics/queries';
import type { TenantTransaction } from '@/lib/db/tenant';
import { SEES_EVERY_CHAT_SQL } from '@/lib/inbox/inbox-scope';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { normaliseFormDefinition } from './definition';
import { screenInputFields } from './flow-json';
import type { FormDefinition } from './types';

export interface FormReport {
  /** Forms WhatsApp accepted and did not report as failed. */
  sent: number;
  delivered: number;
  read: number;
  completed: number;
  /** Accepted first, then reported as not delivered. Not in `sent`. */
  failed: number;
  /** In `sent`, but its chat message is gone (a deleted chat) and it was no campaign's, so delivered and read are not known. */
  statusUnknown: number;
  people: number;
  peopleCompleted: number;
  /** Median seconds from sending to completion; null while nobody completed one. */
  medianSeconds: number | null;
  /** Every screen but the last, whose answer is the completion. Null: the form does not tell us. */
  screens: { title: string; answered: number | null }[] | null;
  /** Sends of the period we know no message of. Null for a limited member. */
  unlinked: number | null;
  /** The member sees only some of the chats, and so only their forms. */
  limited: boolean;
}

/** The screens before the last one, each with the answers that prove it, or a later screen, was sent in; null when no answer of its own does. */
export function reportScreens(definition: FormDefinition): { title: string; proof: string[] | null }[] {
  const fields = definition.screens.map(screenInputFields);
  return definition.screens.slice(0, -1).map((screen, i) => ({
    title: screen.title,
    proof: fields[i].some((field) => field.required || field.type === 'opt_in') ? fields.slice(i).flat().map((field) => field.id) : null,
  }));
}

/** Null when the form is not in this workspace (or is the app's own calendar form). */
export async function formReport(tx: TenantTransaction, accountId: string, formId: string, range: AnalyticsRange): Promise<FormReport | null> {
  const [form] = await tx.$queryRaw<{ definition: unknown; uses_endpoint: boolean; everything: boolean }[]>(Prisma.sql`
    SELECT definition, uses_endpoint, ${Prisma.raw(SEES_EVERY_CHAT_SQL)} AS everything FROM whatsapp_forms
    WHERE account_id=${accountId}::uuid AND id=${formId}::uuid AND system_kind IS NULL`);
  if (!form) return null;
  await withoutJit(tx);
  // Whole sets are joined, not one message looked up per send: for a workspace the table statistics do not know yet, the planner
  // took an index on the workspace alone for each of them (40,000 sends: two minutes).
  await tx.$queryRaw`SELECT set_config('enable_nestloop', 'off', true)`;
  const from = Prisma.sql`${range.from.toISOString()}::timestamptz`;
  const to = Prisma.sql`${range.to.toISOString()}::timestamptz`;
  const screens = form.uses_endpoint ? reportScreens(normaliseFormDefinition(form.definition)) : null;
  // A campaign's session has no chat of its own; its message in the chat does.
  const visible = form.everything ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM conversations c
    WHERE c.account_id=s.account_id AND c.id=COALESCE(s.conversation_id, m.conversation_id) AND ${conversationVisible('c')})`;
  const answered = screens?.map(({ proof }) => (proof
    ? Prisma.sql`count(*) FILTER (WHERE ok AND (done OR jsonb_exists_any(answers, ${proof}::text[])))::int` : Prisma.sql`NULL::int`)) ?? [];
  const [row] = await tx.$queryRaw<(Omit<FormReport, 'screens' | 'unlinked' | 'limited'> & { answered: (number | null)[] })[]>(Prisma.sql`
    WITH m AS (SELECT message_id, status, conversation_id FROM messages
      WHERE account_id=${accountId}::uuid AND message_id IS NOT NULL AND created_at >= ${from} - interval '1 day' AND created_at < ${to} + interval '1 day'),
    -- A campaign's person has a status of their own, also when the chat is deleted. Found by an array, not a join (see above).
    r AS (SELECT whatsapp_message_id, CASE status WHEN 'replied' THEN 'read' ELSE status END AS status FROM broadcast_recipients
      WHERE account_id=${accountId}::uuid AND whatsapp_message_id = ANY(ARRAY(SELECT x.whatsapp_message_id FROM whatsapp_form_sessions x
        WHERE x.account_id=${accountId}::uuid AND x.form_id=${formId}::uuid AND x.sent_at >= ${from} AND x.sent_at < ${to}))),
    sends AS (
      -- One row per send, also if a message were stored in two chats.
      SELECT DISTINCT ON (s.id) s.contact_id, s.answers, CASE WHEN r.status='failed' THEN 'failed' ELSE COALESCE(m.status, r.status) END AS status, s.completed_at IS NOT NULL AS done,
        -- A completed form arrived, whatever a late report says.
        (s.completed_at IS NOT NULL OR (m.status IS DISTINCT FROM 'failed' AND r.status IS DISTINCT FROM 'failed')) AS ok,
        GREATEST(EXTRACT(EPOCH FROM s.completed_at - s.sent_at), 0) AS took
      FROM whatsapp_form_sessions s
      LEFT JOIN m ON m.message_id=s.whatsapp_message_id
      LEFT JOIN r ON r.whatsapp_message_id=s.whatsapp_message_id
      WHERE s.account_id=${accountId}::uuid AND s.form_id=${formId}::uuid AND s.sent_at >= ${from} AND s.sent_at < ${to} ${visible}
      ORDER BY s.id)
    SELECT count(*) FILTER (WHERE ok)::int AS sent,
      count(*) FILTER (WHERE done OR status IN ('delivered','read'))::int AS delivered,
      count(*) FILTER (WHERE done OR status='read')::int AS read,
      count(*) FILTER (WHERE done)::int AS completed,
      count(*) FILTER (WHERE NOT ok)::int AS failed,
      count(*) FILTER (WHERE status IS NULL AND NOT done)::int AS "statusUnknown",
      count(DISTINCT contact_id) FILTER (WHERE ok)::int AS people,
      count(DISTINCT contact_id) FILTER (WHERE done)::int AS "peopleCompleted",
      (percentile_cont(0.5) WITHIN GROUP (ORDER BY took) FILTER (WHERE done))::float8 AS "medianSeconds",
      ARRAY[${answered.length ? Prisma.join(answered) : Prisma.empty}]::int[] AS answered
    FROM sends`);
  const { answered: counts, ...figures } = row;
  let unlinked: number | null = null;
  if (form.everything) {
    const [none] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM whatsapp_form_sessions
      WHERE account_id=${accountId}::uuid AND form_id=${formId}::uuid AND created_at >= ${from} AND created_at < ${to} AND sent_at IS NULL`);
    unlinked = none.n;
  }
  return { ...figures, screens: screens?.map(({ title }, i) => ({ title, answered: counts[i] })) ?? null, unlinked, limited: !form.everything };
}
