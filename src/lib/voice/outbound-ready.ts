/**
 * Whether a line may be used to call somebody (ca3-b, design 9.7). Server only. Asked by the gate for calls out (outbound-gate.ts), in the
 * transaction that starts a call, for every call. It can only refuse: null says that nothing here is missing, not that a call is allowed (plan, money, consent
 * and hours are other questions). The caller must still check itself: a price that is not paid (rentRefusal), a workspace that is suspended or
 * closing (suspensionReason), the owner's wish to give the number back (voice_lines.release_requested_at), and an approval that was last confirmed
 * long ago, because the phone company could not be read since (voice_provider_accounts.checked_at).
 *
 * Fails closed: with the switch off, for a line it cannot see (another workspace, a role that may not read the approval or the declaration), and
 * for our own line too until it has both. A fault is thrown, never read as a yes.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { voiceLinesEnabled } from './flag';

export type OutboundLineRefusal = 'lines_off' | 'line_not_active' | 'kyc_missing' | 'declaration_missing';

/**
 * Reads only, and locks nothing. The application must have been accepted in the last answer of the phone company that we could read, and the line itself
 * declared: a new number needs its own declaration.
 */
export async function lineOutboundRefusal(tx: TenantTransaction, accountId: string, lineId: string): Promise<OutboundLineRefusal | null> {
  if (!voiceLinesEnabled()) return 'lines_off';
  const [line] = await tx.$queryRaw<{ active: boolean; accepted: boolean; declared: boolean }[]>`SELECT l.status = 'active' AS active,
      EXISTS (SELECT 1 FROM voice_provider_accounts p WHERE p.account_id = l.account_id AND p.kyc_status = 'accepted') AS accepted,
      EXISTS (SELECT 1 FROM voice_line_declarations d WHERE d.account_id = l.account_id AND d.line_id = l.id AND d.withdrawn_at IS NULL) AS declared
    FROM voice_lines l WHERE l.account_id = ${accountId}::uuid AND l.id = ${lineId}::uuid AND l.deleted_at IS NULL`;
  if (line?.active !== true) return 'line_not_active';
  if (line.accepted !== true) return 'kyc_missing';
  return line.declared === true ? null : 'declaration_missing';
}
