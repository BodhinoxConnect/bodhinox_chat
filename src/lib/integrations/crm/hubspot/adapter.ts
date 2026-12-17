// HubSpot (v2.1-d). Adds and links contacts; a contact already there is never changed.
import { phoneMatch } from '../phone-match';
import type { CrmField } from '../providers';
import { CrmError, type CrmAdapter, type CrmSession } from '../types';
import { CONTACTS, host, hubspotAuthorizeUrl, hubspotCall, hubspotToken, isId, OBJECTS, PROPERTIES, requireConfig } from './api';
import { hubspotStatus } from './config';

const OBJECT = 'contact';
const PHONES = ['phone', 'mobilephone', 'hs_whatsapp_phone_number'] as const;
const SUFFIX_DIGITS = 8;
// HubSpot's own ids for "this note / call belongs to this contact". 194 is in HubSpot's guide. 202 was not found there: check it on a test
// account before v2.1-i uses notes.
const NOTE_TO_CONTACT = 202, CALL_TO_CONTACT = 194;

type Row = { id?: unknown; properties?: Record<string, unknown> };
function rowsOf(json: Record<string, unknown> | null): Row[] {
  if (!json || !Array.isArray(json.results)) throw new CrmError('unavailable', 'bad_answer');
  return json.results.filter((r): r is Row => !!r && typeof r === 'object');
}
function contactPath(object: string, id: string): string {
  if (object !== OBJECT || !isId(id)) throw new CrmError('rejected', 'bad_record');
  return `${CONTACTS}/${id}`;
}
/** The id of a record just written. An answer without a usable one means we cannot tell what happened. */
function createdId(json: Record<string, unknown> | null): string {
  const id = json?.id;
  if (!isId(id)) throw new CrmError('unavailable', 'bad_answer');
  return id;
}

const searchPhone = (session: CrmSession, filterGroups: unknown[], pass: number[] = []) => hubspotCall(session, 'POST', `${CONTACTS}/search`, {
  filterGroups, properties: [...PHONES], sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }], limit: 20,
}, { pass });

async function activity(session: CrmSession, object: string, id: string, kind: 'notes' | 'calls', properties: Record<string, string>) {
  contactPath(object, id);
  const { json } = await hubspotCall(session, 'POST', `${OBJECTS}/${kind}`, {
    properties,
    associations: [{ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: kind === 'notes' ? NOTE_TO_CONTACT : CALL_TO_CONTACT }] }],
  });
  return { id: createdId(json) };
}

export const hubspotAdapter: CrmAdapter = {
  provider: 'hubspot',
  auth: 'oauth',
  // HubSpot's documented sign-in parameters do not include a code challenge. What protects the sign-in here is the signed state bound to the
  // admin's session and workspace, used once, plus the client secret. Salesforce (v2.1-f) uses PKCE.
  usesPkce: false,
  status: (env) => hubspotStatus(env),
  stateSecret: () => requireConfig().clientSecret,
  hostAllowed: host.hostAllowed,
  coreFields: { first_name: 'firstname', last_name: 'lastname', phone: 'phone', email: 'email', company: 'company', city: 'city' },
  redirectUri: () => requireConfig().redirectUri,
  authorizeUrl: hubspotAuthorizeUrl,
  exchangeCode: ({ code, redirectUri }) => hubspotToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
  refresh: (credentials) => hubspotToken({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token }),

  async listFields(session) {
    // Every property with its options: far larger than other answers.
    const { json } = await hubspotCall(session, 'GET', PROPERTIES, undefined, { maxBytes: 1024 * 1024 });
    const fields: CrmField[] = [];
    for (const raw of rowsOf(json) as Record<string, unknown>[]) {
      const meta = (raw.modificationMetadata ?? {}) as Record<string, unknown>;
      const type = raw.type === 'number' ? 'number' : raw.type === 'string' ? 'text' : null;
      if (!type || raw.hidden === true || raw.calculated === true || raw.archived === true || meta.readOnlyValue === true) continue;
      if (typeof raw.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(raw.name)) continue;
      fields.push({ name: raw.name, label: typeof raw.label === 'string' && raw.label ? raw.label.slice(0, 200) : raw.name, type });
    }
    return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 500);
  },

  async findByPhone(session, e164) {
    const exact = (propertyName: string) => ({ filters: [{ propertyName, operator: 'EQ', value: e164 }] });
    const digits = e164.replace(/\D/g, '');
    // HubSpot's searchable fields hold no country code, so the last digits only find candidates; phoneMatch decides.
    const ending = (propertyName: string) => ({ filters: [{ propertyName, operator: 'CONTAINS_TOKEN', value: `*${digits.slice(-SUFFIX_DIGITS)}` }] });
    const groups = PHONES.map(exact);
    if (digits.length >= SUFFIX_DIGITS) groups.push(ending('hs_searchable_calculated_phone_number'), ending('hs_searchable_calculated_mobile_number'));
    let answer = await searchPhone(session, groups, [400]);
    // An account without one of these fields refuses the whole search.
    if (answer.status === 400) answer = await searchPhone(session, [exact('phone'), exact('mobilephone')]);
    const rows = rowsOf(answer.json).filter((row) => isId(row.id));
    const having = (wanted: 'same' | 'possible') => rows.filter((row) => PHONES.some((name) => {
      const stored = row.properties?.[name];
      return typeof stored === 'string' && phoneMatch(e164, stored) === wanted;
    }));
    const matches = having('same');
    if (!matches.length) return having('possible').length ? 'possible' : null;
    return { object: OBJECT, id: matches[0].id as string, ...(matches.length > 1 ? { several: true } : {}) };
  },

  async findByEmail(session, email) {
    // Reads the record directly (the search can lag behind) and keeps the address out of the URL. One not found is a 207 with no result.
    const { json } = await hubspotCall(session, 'POST', `${CONTACTS}/batch/read`, { idProperty: 'email', properties: ['email'], inputs: [{ id: email }] });
    const row = rowsOf(json).find((r) => isId(r.id));
    return row ? { object: OBJECT, id: row.id as string } : null;
  },

  async createRecord(session, values) {
    const { json } = await hubspotCall(session, 'POST', CONTACTS, { properties: values });
    return { object: OBJECT, id: createdId(json) };
  },

  async getRecord(session, object, id, fields) {
    const query = new URLSearchParams({ properties: fields.join(',') });
    const { status, json } = await hubspotCall(session, 'GET', `${contactPath(object, id)}?${query}`, undefined, { pass: [404] });
    if (status === 404) return null;
    const found = (json?.properties ?? {}) as Record<string, unknown>;
    return Object.fromEntries(fields.map((name) => [name, typeof found[name] === 'string' ? (found[name] as string) : null]));
  },

  addNote: (session, object, id, note) => activity(session, object, id, 'notes', { hs_timestamp: note.at.toISOString(), hs_note_body: note.text }),

  logCall: (session, object, id, call) => activity(session, object, id, 'calls', {
    hs_timestamp: call.at.toISOString(), hs_call_title: call.title, hs_call_body: call.text ?? '',
    hs_call_direction: call.direction === 'inbound' ? 'INBOUND' : 'OUTBOUND', hs_call_status: call.completed ? 'COMPLETED' : 'NO_ANSWER',
    hs_call_duration: String(Math.max(0, Math.round(call.durationSeconds * 1000))),
    ...(call.recordingUrl ? { hs_call_recording_url: call.recordingUrl } : {}),
  }),

  recordUrl: (connection, object, id) => (object === OBJECT && isId(connection.externalAccountId) && isId(id)
    ? `https://app.hubspot.com/contacts/${connection.externalAccountId}/record/0-1/${id}` : null),
};
