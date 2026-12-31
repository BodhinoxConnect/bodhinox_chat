// LeadSquared (v2.1-g). Connected with the customer's own keys. Adds and links leads; a lead already there is never changed.
//
// Lead.Create is used, not Lead.Capture: a capture updates a lead that exists and posts an activity on it every time, so it would change
// records the customer already has, and a repeat would leave a mark.
import { z } from 'zod';
import { callingCodeLength } from '@/lib/inbox/masking';
import { aiField, fieldLister, joinAiFields } from '../ai-fields';
import { phoneMatch } from '../phone-match';
import type { CrmField } from '../providers';
import { CrmError, type CrmAdapter, type CrmAiField, type CrmGrant, type CrmSession } from '../types';
import { host, isLeadId, isObject, lsqCall, PATHS, rowsOf, UNKNOWN_REFUSAL, writtenId, type Json } from './api';
import { leadSquaredStatus, leadSquaredWebHost, parseLeadSquaredHost } from './config';

const OBJECT = 'lead';
const CITY = 'mx_City';
/** The lengths in LeadSquared's own field list. */
const MAX_LENGTH: Record<string, number> = { FirstName: 100, LastName: 100, Company: 100, [CITY]: 50 };

const KEY = z.string().regex(/^[\x21-\x7e]{8,200}$/);
const KEYS = z.strictObject({
  host: z.string().max(200),
  access_key: KEY,
  secret_key: KEY,
  activity_code: z.string().regex(/^\d{0,5}$/).optional(),
});
const FIELD_ERRORS: Record<string, string> = {
  host: 'invalid_host', access_key: 'invalid_keys', secret_key: 'invalid_keys', activity_code: 'invalid_activity_code',
};
const refuse = (code: string) => new CrmError('rejected', code);
const notAvailable = () => refuse('not_available');

function requireLead(object: string, id: string): void {
  if (object !== OBJECT || !isLeadId(id)) throw refuse('bad_record');
}

/** The code of the call activity must exist, and must not ask for fields we do not send: every call would be refused later. */
async function checkActivityCode(session: Pick<CrmSession, 'apiBase' | 'credentials'>, code: string): Promise<void> {
  let setting: unknown;
  try {
    setting = await lsqCall(session, 'GET', PATHS.activitySetting, { query: { code } });
  } catch (error) {
    if (error instanceof CrmError && error.code !== 'not_allowed' && (error.kind === 'rejected' || error.code === UNKNOWN_REFUSAL))
      throw refuse('invalid_activity_code');
    throw error;
  }
  if (!isObject(setting) || typeof setting.ID !== 'string' || !setting.ID) throw refuse('invalid_activity_code');
  if (Array.isArray(setting.Fields) && setting.Fields.some((field) => isObject(field) && field.IsMandatory === true))
    throw refuse('activity_required_fields');
}

async function connect(input: unknown): Promise<CrmGrant> {
  const parsed = KEYS.safeParse(input);
  if (!parsed.success) throw refuse(FIELD_ERRORS[String(parsed.error.issues[0]?.path[0])] ?? 'invalid_request');
  const pasted = parseLeadSquaredHost(parsed.data.host);
  if (!pasted) throw refuse('invalid_host');
  const activityCode = parsed.data.activity_code ?? '';
  const credentials = { accessKey: parsed.data.access_key, secretKey: parsed.data.secret_key, activityCode };
  // Every region answers this one. The answer also holds a session id: take only what is named here.
  const user = await lsqCall({ apiBase: `https://${pasted}`, credentials }, 'GET', PATHS.user);
  if (!isObject(user)) throw refuse('unexpected_answer');
  const named = isObject(user.LSQCommonServiceURLs) ? user.LSQCommonServiceURLs.api : null;
  // The account's own region, also when another one was pasted.
  const apiHost = named ? parseLeadSquaredHost(String(named)) : pasted;
  if (!apiHost) throw refuse('invalid_host');
  const org = user.OrgId;
  if (typeof org !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(org)) throw refuse('unexpected_answer');
  const apiBase = `https://${apiHost}`;
  if (activityCode) await checkActivityCode({ apiBase, credentials }, activityCode);
  const label = typeof user.OrgDisplayName === 'string' ? user.OrgDisplayName.replace(/\p{Cc}/gu, ' ').trim().slice(0, 200) : '';
  // The org alone: it is unique across regions, and the host may be the one pasted. The same org through another host stays the same row.
  return { credentials, expiresAt: null, externalAccountId: org, externalLabel: label || org, apiBase, scopes: [] };
}

const writeNote = async (session: CrmSession, id: string, text: string) =>
  ({ id: writtenId(await lsqCall(session, 'POST', PATHS.createNote, { body: { RelatedProspectId: id, Note: text } })) });

const leadsByPhone = async (session: CrmSession, phone: string) => rowsOf(await lsqCall(session, 'GET', PATHS.leadByPhone, { query: { phone } }));
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null);

const attributes = (values: Record<string, string>) => Object.entries(values).filter(([, value]) => value).map(([Attribute, value]) => {
  if (Attribute !== 'Phone') return { Attribute, Value: MAX_LENGTH[Attribute] ? value.slice(0, MAX_LENGTH[Attribute]) : value };
  // '+91-9876543210', as in LeadSquared's examples (UNCONFIRMED that it must be so).
  const digits = value.replace(/\D/g, ''), code = callingCodeLength(digits);
  return { Attribute, Value: `+${digits.slice(0, code)}-${digits.slice(code)}` };
});

const FIELD_NAME = /^mx_[A-Za-z0-9_]{1,60}$/;
/** A 'Select' can also be a MultiSelect. */
const ONE_OPTION: readonly unknown[] = ['Dropdown', 'SearchableDropdown', 'DropdownWithOthers'];
/**
 * v3.4-e. LeadSquared's guides: a dropdown takes the option's Value. Dates are left out: every date is a date and time in UTC there, and no
 * guide says which day an account in another time zone then shows. A dropdown that hangs on another field, and a field locked after the lead
 * is made, are left out too. Only custom fields, as for 'map', so never the owner or the lead stage.
 */
async function aiFields(session: CrmSession): Promise<CrmAiField[]> {
  // With the options, so much larger than the list for 'map'.
  const rows = rowsOf(await lsqCall(session, 'GET', PATHS.leadFields, { maxBytes: 4 * 1024 * 1024 }));
  return joinAiFields(rows.map((raw) => {
    const type = raw.DataType === 'Number' ? 'number' : raw.DataType === 'Text' || raw.DataType === 'String' ? 'text'
      : raw.DataType === 'Select' && ONE_OPTION.includes(raw.RenderTypeTextValue) && raw.AllowMultiple !== true ? 'choice' : null;
    if (!type || raw.IsReadOnly === true || raw.IsEncrypted === true || raw.IsDerived === true || raw.IsVisible === false) return null;
    if (raw.ParentField || raw.LockAfterCreate === true || raw.LockAfterCreate === 1) return null;
    if (typeof raw.SchemaName !== 'string' || !FIELD_NAME.test(raw.SchemaName) || raw.SchemaName === CITY) return null;
    const options = (Array.isArray(raw.Options) ? raw.Options.filter(isObject) : []).map((o) => ({ value: o.Value }));
    return aiField(OBJECT, raw.SchemaName, raw.DisplayName, type, { options });
  }));
}

export const leadsquaredAdapter: CrmAdapter = {
  provider: 'leadsquared',
  auth: 'keys',
  usesPkce: false,
  status: (env) => leadSquaredStatus(env),
  stateSecret: () => { throw notAvailable(); },
  hostAllowed: host.hostAllowed,
  coreFields: { first_name: 'FirstName', last_name: 'LastName', phone: 'Phone', email: 'EmailAddress', company: 'Company', city: CITY },

  async connectWithKeys(input) {
    try {
      return await connect(input);
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      if (error.code === 'not_allowed') throw refuse('no_permission');
      // A 400 or another 4xx on the key check is not a wrong key: the request or the answer was unusable.
      if (error.code === 'invalid_value' || error.code === 'rejected') throw refuse('unexpected_answer');
      throw error;
    }
  },

  listFields: fieldLister(async (session) => {
    const fields: CrmField[] = [];
    for (const raw of rowsOf(await lsqCall(session, 'GET', PATHS.leadFields, { query: { excludeOptionSets: '1' }, maxBytes: 1024 * 1024 }))) {
      const type = raw.DataType === 'Number' ? 'number' : raw.DataType === 'Text' || raw.DataType === 'String' ? 'text' : null;
      if (!type || raw.IsReadOnly === true || raw.IsEncrypted === true || raw.IsDerived === true) continue;
      const name = raw.SchemaName;
      if (typeof name !== 'string' || !FIELD_NAME.test(name) || name === CITY) continue;
      fields.push({ name, label: typeof raw.DisplayName === 'string' && raw.DisplayName ? raw.DisplayName.slice(0, 200) : name, type });
    }
    return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 500);
  }, aiFields),

  // The number has to be in the address: it is the only documented way. Nothing here or in http.ts logs an address.
  async findByPhone(session, e164) {
    const digits = e164.replace(/\D/g, '');
    let rows = await leadsByPhone(session, digits);
    if (!rows.length) rows = await leadsByPhone(session, digits.slice(callingCodeLength(digits)));
    // LeadSquared returns one lead, perhaps with another country's number; phoneMatch decides. A number typed without its country code is
    // only 'possible': nobody is linked or added on it.
    const having = (wanted: 'same' | 'possible') => rows.find((row) => isLeadId(row.ProspectID)
      && (phoneMatch(e164, textOf(row.Phone)) === wanted || phoneMatch(e164, textOf(row.Mobile)) === wanted));
    const match = having('same');
    if (match) return { object: OBJECT, id: match.ProspectID as string };
    return having('possible') ? 'possible' : null;
  },

  async findByEmail(session, email) {
    const rows = rowsOf(await lsqCall(session, 'POST', PATHS.leads, { body: {
      Parameter: { LookupName: 'EmailAddress', LookupValue: email, SqlOperator: '=' },
      Columns: { Include_CSV: 'ProspectID,EmailAddress,CreatedOn' },
      Sorting: { ColumnName: 'CreatedOn', Direction: '0' },
      Paging: { PageIndex: 1, PageSize: 5 },
    } }));
    const created = (row: Json) => textOf(row.CreatedOn) ?? '';
    const matches = rows.filter((row) => isLeadId(row.ProspectID) && textOf(row.EmailAddress)?.trim().toLowerCase() === email.toLowerCase())
      .sort((a, b) => created(a).localeCompare(created(b)));
    return matches.length ? { object: OBJECT, id: matches[0].ProspectID as string, ...(matches.length > 1 ? { several: true } : {}) } : null;
  },

  async createRecord(session, values) {
    return { object: OBJECT, id: writtenId(await lsqCall(session, 'POST', PATHS.createLead, { body: attributes(values) })) };
  },

  async getRecord(session, object, id, fields) {
    requireLead(object, id);
    const [lead] = rowsOf(await lsqCall(session, 'GET', PATHS.leadById, { query: { id } }));
    return lead ? Object.fromEntries(fields.map((name) => [name, textOf(lead[name])])) : null;
  },

  // LeadSquared dates a note itself, so `at` is not used.
  async addNote(session, object, id, note) {
    requireLead(object, id);
    return writeNote(session, id, note.text);
  },

  // One write either way, so one send intent covers it: the customer's own call activity, or a note when no code was given.
  async logCall(session, object, id, call) {
    requireLead(object, id);
    const text = [call.title, call.text, call.recordingUrl].filter(Boolean).join('\n');
    const code = session.credentials.activityCode;
    if (!code) return writeNote(session, id, text);
    return { id: writtenId(await lsqCall(session, 'POST', PATHS.createActivity, { body: {
      // UNCONFIRMED that this time is read as UTC.
      RelatedProspectId: id, ActivityEvent: Number(code), ActivityNote: text, ActivityDateTime: call.at.toISOString().slice(0, 19).replaceAll('T', ' '),
    } })) };
  },

  // v2.1-k. UNCONFIRMED answer shape: only Status "Success" passes; anything else readable is bad_answer (reviewed, never re-sent).
  async updateRecord(session, object, id, values) {
    requireLead(object, id);
    const json = await lsqCall(session, 'POST', PATHS.updateLead, {
      query: { leadId: id }, body: attributes(values),
    });
    if (!isObject(json) || json.Status !== 'Success') throw new CrmError('unavailable', 'bad_answer');
  },

  // UNCONFIRMED address.
  recordUrl(connection, object, id) {
    const web = leadSquaredWebHost(parseLeadSquaredHost(connection.apiBase ?? '') ?? '');
    return web && object === OBJECT && isLeadId(id) ? `https://${web}/LeadManagement/LeadDetails?LeadID=${id}` : null;
  },
};
