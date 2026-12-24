/**
 * `calls` webhook change parser (pure; v2.0-a). Tolerant and allow-listed: only ids, enums, times, the
 * caller's identity fields, an SDP offer (string, at most 20,000 characters) and an integer error code
 * are read. Error messages and details text are never read. Business-initiated calls are counted, not
 * parsed, unless outbound calling is on (v2.0-c): then they carry Meta's SDP answer and our own call id
 * (biz_opaque_callback_data, only when it is a UUID), and no caller identity.
 */
import { resolveInboundIdentity, type WaContactPayload, type WaIdentity } from '../wa-identity';

export const MAX_SDP_LENGTH = 20_000;
/** Meta's call id. The '/' of our 'pending/<id>' placeholder is outside it, so no webhook can name a placeholder. */
export const CALL_ID = /^[A-Za-z0-9._:\-=]{1,200}$/;
// Unix seconds between 2017 and 2096: anything else is not a real event time.
const MIN_TS = 1_500_000_000;
const MAX_TS = 4_000_000_000;

export interface ParsedCall {
  id: string;
  event: 'connect' | 'terminate';
  at: Date;
  direction: 'inbound' | 'outbound';
  identity: WaIdentity;
  sdpOffer: string | null;
  /** v2.0-c, outbound connect only. */
  sdpAnswer?: string | null;
  /** v2.0-c, outbound only: our call row's id, echoed by Meta. */
  opaque?: string | null;
  metaStatus: 'COMPLETED' | 'FAILED' | null;
  startTime: Date | null;
  endTime: Date | null;
  durationSeconds: number | null;
  errorCode: number | null;
}

export interface ParsedCallStatus {
  id: string;
  status: 'RINGING' | 'ACCEPTED' | 'REJECTED';
  at: Date;
}

export interface ParsedCallsChange {
  phoneNumberId: string | null;
  calls: ParsedCall[];
  statuses: ParsedCallStatus[];
  errorCode: number | null;
  /** Malformed entries (bad id, event or time). */
  skipped: number;
  /** Business-initiated calls that were not parsed (outbound calling is off). */
  outbound: number;
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {});
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** Unix seconds (number or digits) as a date, or null when out of range. */
export function unixTime(value: unknown): Date | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= MIN_TS && n <= MAX_TS ? new Date(n * 1000) : null;
}

function errorCodeOf(value: unknown): number | null {
  const first = Array.isArray(value) ? obj(value[0]) : {};
  return typeof first.code === 'number' && Number.isInteger(first.code) ? first.code : null;
}

function contactPayload(value: unknown): WaContactPayload | undefined {
  const c = obj(value);
  const profile = obj(c.profile);
  return {
    wa_id: str(c.wa_id), user_id: str(c.user_id), parent_user_id: str(c.parent_user_id),
    profile: { name: str(profile.name), username: str(profile.username) },
  } as WaContactPayload;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCallsChange(value: unknown, opts: { outbound?: boolean } = {}): ParsedCallsChange {
  const v = obj(value);
  const phoneNumberId = str(obj(v.metadata).phone_number_id) ?? null;
  const contacts = Array.isArray(v.contacts) ? v.contacts : [];
  const out: ParsedCallsChange = { phoneNumberId, calls: [], statuses: [], errorCode: errorCodeOf(v.errors), skipped: 0, outbound: 0 };

  for (const item of Array.isArray(v.calls) ? v.calls : []) {
    const call = obj(item);
    const id = str(call.id);
    const event = call.event === 'connect' || call.event === 'terminate' ? call.event : null;
    const at = unixTime(call.timestamp);
    if (!id || !CALL_ID.test(id) || !event || !at) { out.skipped++; continue; }
    const session = obj(call.session);
    const direction = call.direction;
    const outbound = direction === 'BUSINESS_INITIATED';
    if (outbound && !opts.outbound) { out.outbound++; continue; }
    const inbound = direction === 'USER_INITIATED'
      || (direction === undefined && (session.sdp_type === 'offer' || event === 'terminate'));
    if (!inbound && !outbound) { out.skipped++; continue; }
    const sdp = event === 'connect' && session.sdp_type === (outbound ? 'answer' : 'offer') && typeof session.sdp === 'string'
      && session.sdp.length > 0 && session.sdp.length <= MAX_SDP_LENGTH ? session.sdp : null;
    const from = str(call.from);
    const contact = contacts.find((c) => from !== undefined && obj(c).wa_id === from) ?? contacts[0];
    const status = str(call.status)?.toUpperCase();
    const durationSeconds = typeof call.duration === 'number' ? call.duration
      : typeof call.duration === 'string' && /^\d{1,6}$/.test(call.duration) ? Number(call.duration) : null;
    const opaque = str(call.biz_opaque_callback_data);
    out.calls.push({
      id, event, at, direction: outbound ? 'outbound' : 'inbound',
      // Never resolved for our own calls: no contact is ever created from one.
      identity: outbound ? resolveInboundIdentity({}, undefined) : resolveInboundIdentity(
        { from, from_user_id: str(call.from_user_id), from_parent_user_id: str(call.from_parent_user_id) },
        contact === undefined ? undefined : contactPayload(contact)),
      sdpOffer: outbound ? null : sdp,
      ...(outbound ? { sdpAnswer: sdp, opaque: opaque && UUID.test(opaque) ? opaque.toLowerCase() : null } : {}),
      metaStatus: event === 'terminate' && (status === 'COMPLETED' || status === 'FAILED') ? status : null,
      startTime: event === 'terminate' ? unixTime(call.start_time) : null,
      endTime: event === 'terminate' ? unixTime(call.end_time) : null,
      durationSeconds: event === 'terminate' && durationSeconds !== null && Number.isInteger(durationSeconds)
        && durationSeconds >= 0 && durationSeconds <= 86_400 ? durationSeconds : null,
      errorCode: errorCodeOf(call.errors) ?? (event === 'terminate' ? out.errorCode : null),
    });
  }

  for (const item of Array.isArray(v.statuses) ? v.statuses : []) {
    const s = obj(item);
    const id = str(s.id);
    const status = str(s.status)?.toUpperCase();
    const at = unixTime(s.timestamp);
    if (!id || !CALL_ID.test(id) || !at || (status !== 'RINGING' && status !== 'ACCEPTED' && status !== 'REJECTED')) {
      out.skipped++;
      continue;
    }
    out.statuses.push({ id, status, at });
  }
  return out;
}
