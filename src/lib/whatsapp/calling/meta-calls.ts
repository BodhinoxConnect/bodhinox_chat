/**
 * Meta Calling API client (v2.0-a). Settings read/write for a number and call actions (used from v2.0-b).
 * Only allow-listed fields are returned: SIP credentials are never requested (include_sip_credentials is
 * not sent) and anything else in a response, such as a SIP password, is dropped. Callers classify a failure
 * with metaOutcome and never retry an 'uncertain' one (rule 5: no blind re-sends).
 */
import { leaseFetch as fetch } from '@/lib/jobs/lease';
import { WHATSAPP_GRAPH_BASE } from '../graph-version';
import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { MetaApiError, throwMetaError } from '../meta-api';
import { CALL_ID, unixTime } from './parse';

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

// ---- calling the customer (v2.0-c) --------------------------------------------------------------------------

/** Who a call or permission request goes to: a phone number (digits) or a business-scoped user id. */
export interface CallRecipient { target: string; isPhone: boolean }
interface NumberAuth { phoneNumberId: string; accessToken: string }

/** Meta's field for the recipient. Staging refuses anyone not on its allow-list. */
function recipientField(to: CallRecipient): Obj {
  assertStagingRecipient('whatsapp', to.target);
  return to.isPhone ? { to: to.target } : { recipient: to.target };
}

async function post(args: NumberAuth, path: 'calls' | 'messages', body: Obj): Promise<Obj> {
  const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${encodeURIComponent(args.phoneNumberId)}/${path}`, {
    method: 'POST', headers: headers(args.accessToken, true), signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  });
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`);
  return obj(await response.json());
}

/**
 * Places one call. `opaque` (our call row's id) comes back on the connect webhook. A 2xx without a usable call id
 * throws a plain error, which is an unclear outcome: the webhook attaches the id later.
 */
export async function initiateCall(args: NumberAuth & { to: CallRecipient; sdpOffer: string; opaque: string }): Promise<{ callId: string }> {
  const data = await post(args, 'calls', {
    ...recipientField(args.to), action: 'connect', session: { sdp_type: 'offer', sdp: args.sdpOffer }, biz_opaque_callback_data: args.opaque,
  });
  const id = obj(Array.isArray(data.calls) ? data.calls[0] : null).id;
  if (typeof id !== 'string' || !CALL_ID.test(id)) throw new Error('Meta returned no call id');
  return { callId: id };
}

function messageIdOf(data: Obj): { messageId: string } {
  const id = obj(Array.isArray(data.messages) ? data.messages[0] : null).id;
  if (typeof id !== 'string' || !id || id.length > 300) throw new Error('Meta returned no message id');
  return { messageId: id };
}

/** Asks for permission to call with a free-form message (needs an open 24-hour window). */
export async function sendCallPermissionRequest(args: NumberAuth & { to: CallRecipient; bodyText: string }): Promise<{ messageId: string }> {
  return messageIdOf(await post(args, 'messages', {
    ...(args.to.isPhone ? { recipient_type: 'individual' } : {}), ...recipientField(args.to), type: 'interactive',
    interactive: { type: 'call_permission_request', action: { name: 'call_permission_request' }, body: { text: args.bodyText } },
  }));
}

/** Asks with the number's approved template, which carries the call permission component and has no variables. */
export async function sendCallPermissionTemplate(args: NumberAuth & { to: CallRecipient; name: string; language: string }): Promise<{ messageId: string }> {
  return messageIdOf(await post(args, 'messages', {
    ...(args.to.isPhone ? { recipient_type: 'individual' } : {}), ...recipientField(args.to), type: 'template',
    template: { name: args.name, language: { code: args.language } },
  }));
}

export interface MetaCallPermission {
  status: 'no_permission' | 'temporary' | 'permanent';
  expiration: Date | null;
}

/** The contact's permission as Meta has it (a read: safe to repeat). An unknown status throws. */
export async function getCallPermission(args: NumberAuth & { to: CallRecipient }): Promise<MetaCallPermission> {
  const query = new URLSearchParams({ [args.to.isPhone ? 'user_wa_id' : 'recipient']: args.to.target });
  const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${encodeURIComponent(args.phoneNumberId)}/call_permissions?${query}`, {
    headers: headers(args.accessToken), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`);
  const permission = obj(obj(await response.json()).permission);
  const status = permission.status;
  if (status !== 'no_permission' && status !== 'temporary' && status !== 'permanent') throw new Error('Meta returned no permission status');
  const raw = permission.expiration ?? permission.expiration_time;
  return { status, expiration: status === 'temporary' ? unixTime(raw) : null };
}
