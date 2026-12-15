/**
 * Meta Calling API client (v2.0-a). Settings read/write for a number and call actions (used from v2.0-b).
 * Only allow-listed fields are returned: SIP credentials are never requested (include_sip_credentials is
 * not sent) and anything else in a response, such as a SIP password, is dropped. Callers classify a failure
 * with metaOutcome and never retry an 'uncertain' one (rule 5: no blind re-sends).
 */
import { leaseFetch as fetch } from '@/lib/jobs/lease';
import { WHATSAPP_GRAPH_BASE } from '../graph-version';
import { MetaApiError, throwMetaError } from '../meta-api';

export type MetaCallingStatus = 'ENABLED' | 'DISABLED';

export interface CallSettings {
  status: MetaCallingStatus | null;
  sipEnabled: boolean;
  restrictions: { type: string; expiration: number | null }[];
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {});

function headers(accessToken: string, json = false): Record<string, string> {
  return json ? { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` } : { Authorization: `Bearer ${accessToken}` };
}

export async function getCallSettings(args: { phoneNumberId: string; accessToken: string }): Promise<CallSettings> {
  const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${encodeURIComponent(args.phoneNumberId)}/settings`, {
    headers: headers(args.accessToken), signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`);
  const calling = obj(obj(await response.json()).calling);
  const status = calling.status === 'ENABLED' || calling.status === 'DISABLED' ? calling.status : null;
  const sip = obj(calling.sip);
  const list = Array.isArray(obj(calling.restrictions).restrictions_list) ? obj(calling.restrictions).restrictions_list as unknown[] : [];
  return {
    status,
    sipEnabled: sip.status === 'ENABLED',
    restrictions: list.map(obj).filter((r) => typeof r.type === 'string').slice(0, 10).map((r) => ({
      type: String(r.type).slice(0, 64),
      expiration: typeof r.expiration === 'number' && Number.isFinite(r.expiration) ? r.expiration : null,
    })),
  };
}

export async function updateCallSettings(args: { phoneNumberId: string; accessToken: string; status: MetaCallingStatus }): Promise<void> {
  const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${encodeURIComponent(args.phoneNumberId)}/settings`, {
    method: 'POST', headers: headers(args.accessToken, true), signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ calling: { status: args.status } }),
  });
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`);
}

export type CallAction = 'pre_accept' | 'accept' | 'reject' | 'terminate';

export async function callAction(args: {
  phoneNumberId: string; accessToken: string; callId: string; action: CallAction; sdpAnswer?: string;
}): Promise<void> {
  const body: Obj = { messaging_product: 'whatsapp', call_id: args.callId, action: args.action };
  if ((args.action === 'pre_accept' || args.action === 'accept') && args.sdpAnswer) {
    body.session = { sdp_type: 'answer', sdp: args.sdpAnswer };
  }
  const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${encodeURIComponent(args.phoneNumberId)}/calls`, {
    method: 'POST', headers: headers(args.accessToken, true), signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(body),
  });
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`);
}

/**
 * 'refused': Meta answered with a 4xx, so nothing changed and the error can be shown.
 * 'uncertain': timeout, network failure, 5xx or anything else; the change may or may not have applied.
 */
export function metaOutcome(error: unknown): 'refused' | 'uncertain' {
  return error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus <= 499 ? 'refused' : 'uncertain';
}
