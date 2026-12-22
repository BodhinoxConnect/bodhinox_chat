/** The bridge part of GET /api/calls/active (v2.0-h): invites waiting for the member, and the open bridges they are on. Never SDP. */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { BridgeRole, BridgeStatus } from './bridge-state';
import type { CallShapeRow, Member, RingingCall } from './call-actions';
import { callRecordingEnabled } from './recording-flag';

export interface BridgeInvite {
  bridge_id: string;
  expires_at: string;
  from: { name: string | null };
  call: RingingCall;
  /** fix-j: the call is being recorded now, so the teammate is told before joining. */
  recording: boolean;
}
export interface BridgeInfo {
  bridge_id: string;
  call_id: string;
  role: BridgeRole;
  status: BridgeStatus;
  handed_over: boolean;
  peer: { id: string; name: string | null };
  recording: boolean;
  /** For the guest only, who has no call of their own to show. */
  call?: RingingCall;
}

interface Row extends CallShapeRow {
  bridge_id: string; status: BridgeStatus; expires_at: Date; handed_over: boolean; host: boolean; peer_id: string; peer_name: string | null;
  recording: boolean;
}

export async function listBridgeState(
  tx: TenantTransaction, member: Member, shape: (row: CallShapeRow) => RingingCall,
): Promise<{ invites: BridgeInvite[]; bridges: BridgeInfo[] }> {
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    SELECT b.id::text AS bridge_id, b.status, b.expires_at, (b.handed_over_at IS NOT NULL) AS handed_over,
      (b.host_user_id = ${member.userId}::uuid) AS host, peer.id::text AS peer_id,
      (SELECT p.full_name FROM profiles p WHERE p.user_id = peer.id LIMIT 1) AS peer_name,
      (${callRecordingEnabled()}::boolean AND EXISTS (SELECT 1 FROM whatsapp_call_recordings r
        WHERE r.account_id = c.account_id AND r.call_id = c.id AND r.status = 'recording')) AS recording,
      c.id::text AS id, c.started_at, c.conversation_id::text AS conversation_id,
      c.contact_id::text AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone,
      w.id::text AS number_id, COALESCE(NULLIF(w.display_name, ''), w.display_phone_number, w.phone_number_id) AS number_label
    FROM whatsapp_call_bridges b
    JOIN whatsapp_calls c ON c.account_id = b.account_id AND c.id = b.call_id AND c.status = 'accepted'
    JOIN whatsapp_config w ON w.account_id = c.account_id AND w.id = c.whatsapp_config_id
    LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    CROSS JOIN LATERAL (SELECT CASE WHEN b.host_user_id = ${member.userId}::uuid THEN b.guest_user_id ELSE b.host_user_id END AS id) peer
    WHERE b.account_id = ${member.accountId}::uuid
      AND (b.host_user_id = ${member.userId}::uuid OR b.guest_user_id = ${member.userId}::uuid)
      AND (b.status = 'live' OR (b.status IN ('invited', 'joining', 'answered') AND b.expires_at > now()))
      AND member_channel_allows(c.account_id, ${member.userId}::uuid, ${member.role}, 'whatsapp', c.whatsapp_config_id, NULL)
    ORDER BY b.created_at
    LIMIT 10`);
  const invites: BridgeInvite[] = [];
  const bridges: BridgeInfo[] = [];
  for (const row of rows) {
    const name = row.peer_name?.trim() || null;
    if (!row.host && row.status === 'invited') {
      invites.push({ bridge_id: row.bridge_id, expires_at: row.expires_at.toISOString(), from: { name }, call: shape(row), recording: row.recording });
      continue;
    }
    bridges.push({
      bridge_id: row.bridge_id, call_id: row.id, role: row.host ? 'host' : 'guest', status: row.status, handed_over: row.handed_over,
      peer: { id: row.peer_id, name }, recording: row.recording, ...(row.host ? {} : { call: shape(row) }),
    });
  }
  return { invites, bridges };
}
