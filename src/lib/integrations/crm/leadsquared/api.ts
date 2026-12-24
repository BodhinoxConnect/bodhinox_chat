// LeadSquared's addresses, calls and answers (v2.1-g; apidocs.leadsquared.com, read on 18 Dec 2026).
import { crmFetch } from '../http';
import { CrmError } from '../types';
import { isLeadSquaredHost } from './config';

export const PATHS = {
  user: 'Authentication.svc/UserByAccessKey.Get',
  activitySetting: 'ProspectActivity.svc/CustomActivity/GetActivitySetting',
  leadByPhone: 'LeadManagement.svc/RetrieveLeadByPhoneNumber',
  leads: 'LeadManagement.svc/Leads.Get',
  leadById: 'LeadManagement.svc/Leads.GetById',
  createLead: 'LeadManagement.svc/Lead.Create',
  leadFields: 'LeadManagement.svc/LeadsMetaData.Get',
  createNote: 'LeadManagement.svc/CreateNote',
  createActivity: 'ProspectActivity.svc/Create',
  // v2.1-k.
  updateLead: 'LeadManagement.svc/Lead.Update',
} as const;

/** LeadSquared answered "Error" for a reason we do not know. After a write we cannot tell whether it happened. */
export const UNKNOWN_REFUSAL = 'unknown_refusal';
/**
 * Business errors arrive as HTTP 500 with a name. Only these two say for certain that nothing was written; any other name leaves a create
 * unclear, so it waits for an admin and is never repeated. UNCONFIRMED for leads: the documents show the first one for opportunities only.
 */
const DEFINITE: Record<string, string> = {
  MXDuplicateEntryException: 'already_exists', MXMandatoryAttributeMissingException: 'missing_required_field',
};

export const host = { hostAllowed: isLeadSquaredHost };
const LEAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const isLeadId = (value: unknown): value is string => typeof value === 'string' && LEAD_ID.test(value);

export type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const badAnswer = () => new CrmError('unavailable', 'bad_answer');

function parse(body: string): unknown {
  try { return JSON.parse(body); } catch { return undefined; }
}

/** One call. The keys travel in the two headers only, never in the address as in most of LeadSquared's examples. */
export async function lsqCall(session: { apiBase: string | null; credentials: Record<string, string> }, method: 'GET' | 'POST',
  path: (typeof PATHS)[keyof typeof PATHS], input: { query?: Record<string, string>; body?: unknown; maxBytes?: number } = {}): Promise<unknown> {
  const query = input.query ? `?${new URLSearchParams(input.query)}` : '';
  const { status, body } = await crmFetch(host, `${session.apiBase}/v2/${path}${query}`, {
    method,
    headers: {
      'x-LSQ-AccessKey': session.credentials.accessKey, 'x-LSQ-SecretKey': session.credentials.secretKey,
      ...(input.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  }, input.maxBytes);
  if (status === 401) throw new CrmError('auth', 'invalid_keys');
  if (status === 403) throw new CrmError('rejected', 'not_allowed');
  if (status === 429) throw new CrmError('rate_limited', 'rate_limited');
  // Our part of a body is fixed, so what LeadSquared did not accept is one of the values.
  if (status === 400) throw new CrmError('rejected', 'invalid_value');
  if (status >= 400 && status < 500) throw new CrmError('rejected', 'rejected');
  const json = parse(body);
  if (status === 500 && isObject(json) && json.Status === 'Error') {
    const name = json.ExceptionType;
    if (typeof name === 'string' && Object.hasOwn(DEFINITE, name)) throw new CrmError('rejected', DEFINITE[name]);
    throw new CrmError('unavailable', UNKNOWN_REFUSAL);
  }
  if (status < 200 || status >= 300) throw new CrmError('unavailable', 'unreachable');
  if (json === undefined) throw badAnswer();
  return json;
}

export function rowsOf(json: unknown): Json[] {
  if (!Array.isArray(json)) throw badAnswer();
  return json.filter(isObject);
}

/** The id of what was just written. Without "Success" and a usable id we cannot tell what happened. */
export function writtenId(json: unknown): string {
  const id = isObject(json) && json.Status === 'Success' && isObject(json.Message) ? json.Message.Id : null;
  if (!isLeadId(id)) throw badAnswer();
  return id;
}
