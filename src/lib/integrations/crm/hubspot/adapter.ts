// HubSpot (v2.1-d). Adds and links contacts. A contact already there is changed only by the opt-in chat-link field (v2.1-k).
import { phoneMatch } from '../phone-match';
import { aiField, fieldLister, joinAiFields } from '../ai-fields';
import type { CrmField } from '../providers';
import { CrmError, type CrmAdapter, type CrmAiField, type CrmSession } from '../types';
import { CONTACTS, host, hubspotAuthorizeUrl, hubspotCall, hubspotToken, isId, OBJECTS, OWNERS, PROPERTIES, requireConfig } from './api';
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

/** hs_note_body is rich text (v2.1-i): customer text is escaped so it is never read as HTML, and each line stays a line. */
const noteHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');

/** One read whose refusal (no access, not there) only hides that part. */
async function readable(session: CrmSession, path: string): Promise<Record<string, unknown> | null> {
  try {
    return (await hubspotCall(session, 'GET', path)).json;
  } catch (error) {
    if (error instanceof CrmError && error.kind === 'rejected') return null;
    throw error;
  }
}

const CORE = { first_name: 'firstname', last_name: 'lastname', phone: 'phone', email: 'email', company: 'company', city: 'city' } as const;
const PROPERTY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
// Every property with its options: far larger than other answers.
const allProperties = async (session: CrmSession) =>
  rowsOf((await hubspotCall(session, 'GET', PROPERTIES, undefined, { maxBytes: 1024 * 1024 })).json) as Record<string, unknown>[];

/** HubSpot moves the lifecycle stage forward only, so an old value could not be put back. The six core details have their own way there. */
const NOT_FOR_AI: ReadonlySet<string> = new Set([...Object.values(CORE), 'lifecyclestage']);
/** select and radio hold one option; checkbox holds several, and booleancheckbox is a yes or no. */
const ONE_OPTION: readonly unknown[] = ['select', 'radio'];
/**
 * v3.4-e. HubSpot's guides: an enumeration takes the option's internal value, a date YYYY-MM-DD. A semicolon separates options, so an option
 * with one in it is left out. Owner and user fields keep their options outside the property or name the object they refer to.
 */
async function aiFields(session: CrmSession): Promise<CrmAiField[]> {
  return joinAiFields((await allProperties(session)).map((raw) => {
    const meta = (raw.modificationMetadata ?? {}) as Record<string, unknown>;
    const type = raw.type === 'number' ? 'number' : raw.type === 'string' ? 'text' : raw.type === 'date' ? 'date'
      : raw.type === 'enumeration' && ONE_OPTION.includes(raw.fieldType) ? 'choice' : null;
    if (!type || raw.hidden === true || raw.archived === true || raw.calculated === true || meta.readOnlyValue === true) return null;
    if (raw.fieldType === 'calculation_equation' || raw.externalOptions === true || raw.referencedObjectType) return null;
    if (raw.dataSensitivity !== undefined && raw.dataSensitivity !== 'non_sensitive') return null;
    if (typeof raw.name !== 'string' || !PROPERTY_NAME.test(raw.name) || NOT_FOR_AI.has(raw.name)) return null;
    const options = (Array.isArray(raw.options) ? raw.options : []).filter((o): o is { value: unknown; label?: unknown } =>
      !!o && typeof o === 'object' && o.hidden !== true && !String(o.value).includes(';'));
    return aiField(OBJECT, raw.name, raw.label, type, { options,
      money: raw.showCurrencySymbol === true || raw.numberDisplayHint === 'currency' || !!raw.currencyPropertyName });
  }));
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
  coreFields: CORE,
  redirectUri: () => requireConfig().redirectUri,
  authorizeUrl: hubspotAuthorizeUrl,
  exchangeCode: ({ code, redirectUri }) => hubspotToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
  refresh: (credentials) => hubspotToken({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token }),

  listFields: fieldLister(async (session, purpose) => {
    const display = purpose === 'display';
    const fields: CrmField[] = [];
    for (const raw of await allProperties(session)) {
      const meta = (raw.modificationMetadata ?? {}) as Record<string, unknown>;
      const type = raw.type === 'number' ? 'number' : raw.type === 'string' || display ? 'text' : null;
      if (!type || raw.hidden === true || raw.archived === true) continue;
      if (display ? raw.dataSensitivity !== undefined && raw.dataSensitivity !== 'non_sensitive' : raw.calculated === true || meta.readOnlyValue === true) continue;
      if (typeof raw.name !== 'string' || !PROPERTY_NAME.test(raw.name)) continue;
      fields.push({ name: raw.name, label: typeof raw.label === 'string' && raw.label ? raw.label.slice(0, 200) : raw.name, type });
    }
    return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, display ? 1000 : 500);
  }, aiFields),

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

  async describeRecord(session, _object, values) {
    const owner = values.hubspot_owner_id, stage = values.lifecyclestage;
    const person = isId(owner) ? await readable(session, `${OWNERS}/${owner}?idProperty=id`) : null;
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    const property = stage ? await readable(session, `${PROPERTIES}/lifecyclestage`) : null;
    const option = (Array.isArray(property?.options) ? property.options : []).find((o): o is { label?: unknown } => !!o && typeof o === 'object' && o.value === stage);
    return { owner: [text(person?.firstName), text(person?.lastName)].filter(Boolean).join(' ') || text(person?.email) || null, stage: text(option?.label) || null };
  },

  addNote: (session, object, id, note) => activity(session, object, id, 'notes', { hs_timestamp: note.at.toISOString(), hs_note_body: noteHtml(note.text) }),

  logCall: (session, object, id, call) => activity(session, object, id, 'calls', {
    hs_timestamp: call.at.toISOString(), hs_call_title: call.title, hs_call_body: noteHtml(call.text ?? ''),
    hs_call_direction: call.direction === 'inbound' ? 'INBOUND' : 'OUTBOUND', hs_call_status: call.completed ? 'COMPLETED' : 'NO_ANSWER',
    hs_call_duration: String(Math.max(0, Math.round(call.durationSeconds * 1000))),
    ...(call.recordingUrl ? { hs_call_recording_url: call.recordingUrl } : {}),
  }),

  // v2.1-k. HubSpot answers a PATCH with the record (unconfirmed on a live account): any other answer is bad_answer, so it is reviewed, never re-sent.
  async updateRecord(session, object, id, values) {
    const { json } = await hubspotCall(session, 'PATCH', contactPath(object, id), { properties: values });
    if (createdId(json) !== id) throw new CrmError('unavailable', 'bad_answer');
  },

  recordUrl: (connection, object, id) => (object === OBJECT && isId(connection.externalAccountId) && isId(id)
    ? `https://app.hubspot.com/contacts/${connection.externalAccountId}/record/0-1/${id}` : null),
};
