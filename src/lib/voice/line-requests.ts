/**
 * ca3-b: a workspace asks for a phone number, and takes that back. Everything between is done by us (docs/runbooks/voice-line.md). Server only.
 *
 * Runs as the app role inside withTenant, as settings.ts. The database keeps the order of the steps, sets closed_at and allows one open
 * request per workspace. Audit rows hold ids and codes, never a name.
 */
import { Prisma } from '@prisma/client';

import { requireFeature } from '@/lib/billing/entitlements';
import { requireItemRoom } from '@/lib/billing/limits';
import { withTenant } from '@/lib/db/tenant';
import { audit, lineStage, tellStaff, VoiceSettingsError, type SettingsMember, type VoiceLineStage } from './settings';

export const LINE_DOCUMENTS = ['gst', 'udyam', 'cin'] as const;
export const LINE_AREAS = ['022', '080'] as const;
/** Per workspace in 24 hours, the ones taken back too: staff see a list of 200. */
const REQUESTS_A_DAY = 5;

export interface VoiceLineRequestInput {
  label: string;
  /** The name on the document. The document itself is never sent to the app. */
  legal_name: string;
  document_type: (typeof LINE_DOCUMENTS)[number];
  /** Null: no wish. */
  area: (typeof LINE_AREAS)[number] | null;
}

export interface VoiceLineRequestView extends VoiceLineRequestInput {
  id: string;
  status: 'submitted' | 'checking' | 'needs_customer' | 'approved' | 'rejected';
  stage: VoiceLineStage;
  /** Why we need something, or said no: a code. Null while nobody has chosen one. */
  reason_code: string | null;
  /** ca3-d1: it answers that the business is not in a regulated financial sector. False only for one from before that question: its number cannot go live. */
  not_regulated: boolean;
  created_at: string;
}

type RequestRow = Omit<VoiceLineRequestView, 'stage' | 'status' | 'created_at'> & { status: VoiceLineRequestView['status'] | 'connected' | 'cancelled'; created_at: Date };

const COLUMNS = Prisma.sql`id::text AS id, status, label, legal_name, document_type, area, reason_code, not_regulated_at IS NOT NULL AS not_regulated, created_at`;

/** Null for a request that is over: its line is in the list, or the workspace took it back. */
const view = ({ status, created_at, ...row }: RequestRow): VoiceLineRequestView | null =>
  (status === 'connected' || status === 'cancelled' ? null : { ...row, status, stage: lineStage({ status }), created_at: created_at.toISOString() });

/** The open request, or the last one when we refused it. */
export const currentLineRequest = (ctx: SettingsMember): Promise<VoiceLineRequestView | null> => withTenant(ctx, async (tx) => {
  const [row] = await tx.$queryRaw<RequestRow[]>`SELECT ${COLUMNS} FROM voice_line_requests
    WHERE account_id = ${ctx.accountId}::uuid ORDER BY closed_at IS NOT NULL, created_at DESC, id LIMIT 1`;
  return row ? view(row) : null;
});

/**
 * The caller has read that the number is no emergency line, and has answered that the business is not in a regulated financial sector (ca3-d1);
 * the route takes nothing else. Needs the plan feature and room for one more line
 * (PlanLimitError), as adding the line will. `request_open`: one at a time, also when two are sent at once.
 * `too_many`: the day's requests are used up.
 */
export const requestVoiceLine = (ctx: SettingsMember, input: VoiceLineRequestInput): Promise<VoiceLineRequestView> => withTenant(ctx, async (tx) => {
  await requireFeature(tx, ctx.accountId, 'voice_agent');
  await requireItemRoom(tx, ctx.accountId, 'voice_lines');
  // account_id is the database's default. The one unique key that can meet is that of the open request.
  const [row] = await tx.$queryRaw<RequestRow[]>`INSERT INTO voice_line_requests(label, legal_name, document_type, area, emergency_ack_at, not_regulated_at, created_by)
    VALUES(${input.label}, ${input.legal_name}, ${input.document_type}, ${input.area}, now(), now(), ${ctx.userId}::uuid)
    ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`;
  if (!row) throw new VoiceSettingsError('request_open');
  // With the new one, which goes away again when it is one too many.
  const [day] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM voice_line_requests
    WHERE account_id = ${ctx.accountId}::uuid AND created_at > now() - interval '24 hours'`;
  if (day.n > REQUESTS_A_DAY) throw new VoiceSettingsError('too_many');
  await audit(tx, ctx, 'voice.line.requested', row.id, { document_type: input.document_type, area: input.area });
  return view(row)!;
});

/** Takes the request back. `request_closed` once the line is connected, or we refused it, or it was taken back already. */
export const cancelLineRequest = (ctx: SettingsMember, requestId: string): Promise<void> => withTenant(ctx, async (tx) => {
  // The workspace first, as a purge and the staff functions do.
  await tx.$queryRaw`SELECT 1 FROM accounts WHERE id = ${ctx.accountId}::uuid FOR KEY SHARE`;
  // Locked, so a step we take at the same moment is seen here and not refused by the trigger.
  const [row] = await tx.$queryRaw<{ status: string; closed: boolean }[]>`SELECT status, closed_at IS NOT NULL AS closed FROM voice_line_requests
    WHERE account_id = ${ctx.accountId}::uuid AND id = ${requestId}::uuid FOR UPDATE`;
  if (!row) throw new VoiceSettingsError('not_found');
  if (row.closed) throw new VoiceSettingsError('request_closed');
  await tx.$executeRaw`UPDATE voice_line_requests SET cancelled_at = now() WHERE account_id = ${ctx.accountId}::uuid AND id = ${requestId}::uuid`;
  await audit(tx, ctx, 'voice.line.request_cancelled', requestId, { status_before: row.status });
  // A number may be rented for it already.
  if (row.status === 'approved') await tellStaff(tx, ctx.accountId);
});
