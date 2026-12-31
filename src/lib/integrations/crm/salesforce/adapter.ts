// Salesforce (v2.1-f). A new person becomes a Lead or a Contact, as the admin chose; someone already there is linked and never changed. No
// SOQL or SOSL text is written anywhere here: people are found with parameterizedSearch, and what we look for is data in its JSON body.
import { callingCodeLength } from '@/lib/inbox/masking';
import { aiField, fieldLister, joinAiFields } from '../ai-fields';
import { cleanEmail } from '../field-map';
import { coreFieldNames } from '../panel-fields';
import { phoneMatch } from '../phone-match';
import type { CrmField } from '../providers';
import { CrmError, type CrmAdapter, type CrmAiField, type CrmRecord, type CrmSession } from '../types';
import { host, isObject, salesforceAuthorizeUrl, salesforceCall, salesforceToken, type Json } from './api';
import { requireSalesforceConfig, salesforceStatus } from './config';
import { isFieldName, isIdOf, isSalesforceObject, LOGIN_HOSTS, OBJECTS, originOfLabel, type SalesforceEnvironment, type SalesforceObject } from './hosts';

const CORE = { first_name: 'FirstName', last_name: 'LastName', phone: 'MobilePhone', email: 'Email', company: 'Company', city: 'City' } as const;
/** Salesforce refuses the whole record when one of these is longer. */
const LENGTHS: Record<string, number> = { FirstName: 40, LastName: 80, Company: 255, City: 40, MobilePhone: 40 };
const EMAIL_MAX = 80;
/** What Salesforce itself writes for a lead without a company, which it requires. */
const NO_COMPANY = '[not provided]';
/** The shortest national number phoneMatch accepts. */
const NATIONAL_MIN = 8;
const PHONES = ['Phone', 'MobilePhone', 'HomePhone', 'OtherPhone'] as const;
const CONVERTED = ['IsConverted', 'ConvertedContactId'] as const;
/**
 * Number and email fields are left out: the framework sends free text, and a refusal would hold back the whole person. Values go at up to the
 * framework's own limit, so a longer answer than the Salesforce field holds is refused (docs/integrations/salesforce.md, "What is sent").
 */
const TEXT_TYPES: readonly unknown[] = ['string', 'textarea', 'phone', 'url'];
/** An organisation with many fields answers with several megabytes. */
const DESCRIBE_MAX_BYTES = 4 * 1024 * 1024;
const CONVERTED_MAX = 5;
/** The panel's core fields of a lead that a contact does not have. */
const LEAD_ONLY: ReadonlySet<string> = new Set(coreFieldNames('salesforce', 'lead').filter((name) => !coreFieldNames('salesforce', 'contact').includes(name)));

type Options = { environment: SalesforceEnvironment; create_as: SalesforceObject };
function parseOptions(input: unknown): Options {
  const raw = input === undefined ? {} : input;
  if (!isObject(raw) || Object.keys(raw).some((key) => key !== 'environment' && key !== 'create_as')) throw new CrmError('rejected', 'invalid_options');
  const { environment = 'production', create_as: object = 'lead' } = raw;
  if ((environment !== 'production' && environment !== 'sandbox') || !isSalesforceObject(object)) throw new CrmError('rejected', 'invalid_options');
  return { environment, create_as: object };
}
const createAs = (session: Pick<CrmSession, 'providerOptions'>): SalesforceObject =>
  (session.providerOptions?.create_as === 'contact' ? 'contact' : 'lead');

/** Cut to a length as Salesforce counts it, never through the middle of an emoji. */
const cut = (value: string, max: number) => value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

// ---------------------------------------------------------------------------
// Finding a person

/** Salesforce's reserved search characters, each with a backslash in front, so that an address is only ever text. */
const escapeSearch = (value: string) => value.replace(/[?&|!{}[\]()^~*:\\"'+-]/g, '\\$&');

type Wanted = { name: string; fields: string[] }[];
/**
 * From most to least complete. Salesforce refuses the whole search when one field or object is hidden from the admin who signed in: first the
 * optional phone fields go, then the object we do not add to.
 */
function attempts(session: CrmSession, phone: boolean): Wanted[] {
  const fields = (object: SalesforceObject, extra: boolean): string[] => ['Id', 'CreatedDate',
    ...(phone ? ['Phone', 'MobilePhone', ...(extra && object === 'contact' ? ['HomePhone', 'OtherPhone'] : [])] : ['Email']),
    ...(object === 'lead' ? CONVERTED : [])];
  const want = (objects: readonly SalesforceObject[], extra: boolean): Wanted =>
    objects.map((object) => ({ name: OBJECTS[object], fields: fields(object, extra) }));
  return [...(phone ? [want(['contact', 'lead'], true)] : []), want(['contact', 'lead'], false), want([createAs(session)], false)];
}

/** Shortens `left` to the searches Salesforce still accepts. A refusal of the last one throws: read as "nobody" it would add the person twice. */
async function search(session: CrmSession, q: string, scope: 'PHONE' | 'EMAIL', left: Wanted[]): Promise<Json[]> {
  for (;;) {
    try {
      const json = await salesforceCall(session, 'POST', '/parameterizedSearch',
        { q, in: scope, spellCorrection: false, overallLimit: 40, defaultLimit: 20, sobjects: left[0] });
      if (!Array.isArray(json.searchRecords)) throw new CrmError('unavailable', 'bad_answer');
      return json.searchRecords.filter(isObject);
    } catch (error) {
      if (!(error instanceof CrmError) || error.code !== 'field_not_found' || left.length < 2) throw error;
      left.shift();
    }
  }
}

const age = (row: Json) => Date.parse(String(row.CreatedDate)) || Number.MAX_SAFE_INTEGER;
const byAge = (a: Json, b: Json) => age(a) - age(b) || (String(a.Id) < String(b.Id) ? -1 : 1);

/** One of the rows that really match: a contact before an open lead, the oldest first. A converted lead counts as the contact it became. */
async function choose(session: CrmSession, rows: Json[]): Promise<CrmRecord | null> {
  const contacts = rows.filter((row) => isIdOf('contact', row.Id)), allLeads = rows.filter((row) => isIdOf('lead', row.Id));
  const leads = allLeads.filter((row) => row.IsConverted !== true);
  if (!contacts.length) {
    const became = new Set(allLeads.filter((row) => row.IsConverted === true).map((row) => row.ConvertedContactId).filter((id) => isIdOf('contact', id)));
    for (const id of [...became].slice(0, CONVERTED_MAX)) {
      try {
        contacts.push(await salesforceCall(session, 'GET', `/sobjects/Contact/${id}?fields=Id,CreatedDate`));
      } catch (error) {
        // Deleted since, or hidden from the admin who signed in.
        if (!(error instanceof CrmError) || (error.code !== 'record_not_found' && error.code !== 'not_allowed')) throw error;
      }
    }
  }
  const object: SalesforceObject = contacts.length ? 'contact' : 'lead';
  const [first] = (contacts.length ? contacts : leads).sort(byAge);
  if (!first) return null;
  if (!isIdOf(object, first.Id)) throw new CrmError('unavailable', 'bad_answer');
  return { object, id: first.Id, ...(contacts.length + leads.length > 1 ? { several: true } : {}) };
}

/** The fields of one object, as Salesforce describes them. */
async function describeFields(session: CrmSession, object: SalesforceObject): Promise<Json[]> {
  let json: Json;
  try {
    json = await salesforceCall(session, 'GET', `/sobjects/${OBJECTS[object]}/describe`, undefined, DESCRIBE_MAX_BYTES);
  } catch (error) {
    throw error instanceof CrmError && error.code === 'bad_answer' ? new CrmError('rejected', 'too_many_fields') : error;
  }
  if (!Array.isArray(json.fields)) throw new CrmError('unavailable', 'bad_answer');
  return json.fields.filter(isObject);
}
/** Not text an agent reads: a file, a compound address or place, a record id, or a lookup (which holds another record's id). */
const NOT_SHOWN: readonly unknown[] = ['base64', 'address', 'location', 'id', 'reference'];

// ---------------------------------------------------------------------------
// Records

/** Shortens our values and gives them the names this object has: a contact has no Company, and its city is MailingCity. */
function fit(object: SalesforceObject, record: Record<string, string>): void {
  if (record.Email && record.Email.length > EMAIL_MAX) delete record.Email;
  for (const [name, max] of Object.entries(LENGTHS)) if (record[name]) record[name] = cut(record[name], max);
  if (object === 'lead') return;
  if (record.City) record.MailingCity = record.City;
  delete record.City;
  delete record.Company;
}

function recordPath(object: string, id: string): string {
  if (!isSalesforceObject(object) || !isIdOf(object, id)) throw new CrmError('rejected', 'bad_record');
  return `/sobjects/${OBJECTS[object]}/${id}`;
}

/** Adds one record. An answer without a usable id means we cannot tell whether it is there, and nothing may send it again. */
async function insert(session: CrmSession, name: string, kind: 'lead' | 'contact' | 'task', record: Json): Promise<string> {
  const json = await salesforceCall(session, 'POST', `/sobjects/${name}`, record);
  if (json.success !== true || !isIdOf(kind, json.id)) throw new CrmError('unavailable', 'bad_answer');
  return json.id;
}

/** The record to read or write on: a converted lead takes no new activity, so its contact is used. */
async function livePerson(session: CrmSession, object: string, id: string): Promise<{ path: string; id: string; followed?: true }> {
  const path = recordPath(object, id);
  if (object !== 'lead') return { path, id };
  const lead = await salesforceCall(session, 'GET', `${path}?fields=${['Id', ...CONVERTED].join(',')}`);
  if (lead.IsConverted !== true) return { path, id };
  if (!isIdOf('contact', lead.ConvertedContactId)) throw new CrmError('rejected', 'record_not_found');
  return { path: recordPath('contact', lead.ConvertedContactId), id: lead.ConvertedContactId, followed: true };
}

/**
 * Notes and calls are completed tasks. ActivityDate is the UTC day of `at`: a chat at 02:00 in India lands on the day before. v2.1-i and
 * v2.1-j should pass the workspace's local day when they start calling this.
 */
async function addTask(session: CrmSession, object: string, id: string, input: { subject: string; text: string; at: Date }, extra: Json = {}): Promise<{ id: string }> {
  const person = await livePerson(session, object, id);
  return { id: await insert(session, 'Task', 'task', {
    WhoId: person.id, Subject: cut(input.subject, 255), Description: cut(input.text, 32_000), Status: 'Completed',
    ActivityDate: input.at.toISOString().slice(0, 10), ...extra,
  }) };
}

/** The six core details have their own way there; MailingCity is a contact's City. */
const NOT_FOR_AI: ReadonlySet<string> = new Set([...Object.values(CORE), 'MailingCity']);
/**
 * v3.4-e. Salesforce's guides: a picklist takes the option's value (never its label), a date yyyy-MM-dd. A dependent picklist is left out:
 * its options hang on another field. Multi-select picklists and owners (references) have their own types.
 */
async function aiFields(session: CrmSession): Promise<CrmAiField[]> {
  const perObject = await Promise.all((['lead', 'contact'] as const).map(async (object) => (await describeFields(session, object)).map((raw) => {
    const type = TEXT_TYPES.includes(raw.type) ? 'text' : raw.type === 'date' ? 'date' : raw.type === 'picklist' && raw.dependentPicklist !== true ? 'choice' : null;
    if (!type || raw.updateable !== true || raw.calculated === true || raw.deprecatedAndHidden === true) return null;
    if (!isFieldName(raw.name) || NOT_FOR_AI.has(raw.name)) return null;
    const options = (Array.isArray(raw.picklistValues) ? raw.picklistValues.filter(isObject) : []).filter((o) => o.active === true)
      .map((o) => ({ value: o.value, label: o.label }));
    return aiField(object, raw.name, raw.label, type, { options });
  })));
  return joinAiFields(perObject.flat());
}

export const salesforceAdapter: CrmAdapter = {
  provider: 'salesforce',
  auth: 'oauth',
  usesPkce: true,
  status: (env) => salesforceStatus(env),
  stateSecret: () => requireSalesforceConfig().clientSecret,
  hostAllowed: host.hostAllowed,
  coreFields: CORE,
  lastNameRequired: true,
  redirectUri: () => requireSalesforceConfig().redirectUri,
  parseConnectOptions: parseOptions,
  authorizeUrl: ({ state, codeChallenge, redirectUri, options }) =>
    salesforceAuthorizeUrl({ state, codeChallenge, redirectUri, environment: parseOptions(options).environment }),

  async exchangeCode({ code, verifier, redirectUri, options }) {
    const chosen = parseOptions(options);
    const grant = await salesforceToken(LOGIN_HOSTS[chosen.environment], { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
    // Before anything is saved: does this edition have API access, and may this person add a lead or contact? The answer also lists recently
    // viewed records; only `createable` is read.
    let createable = false;
    try {
      const { objectDescribe } = await salesforceCall(grant, 'GET', `/sobjects/${OBJECTS[chosen.create_as]}`);
      createable = isObject(objectDescribe) && objectDescribe.createable === true;
    } catch (error) {
      if (!(error instanceof CrmError) || (error.code !== 'not_allowed' && error.code !== 'record_not_found')) throw error;
    }
    if (!createable) throw new CrmError('rejected', 'missing_permission');
    return { ...grant, providerOptions: chosen };
  },

  refresh: (credentials) => salesforceToken(credentials.login_host, { grant_type: 'refresh_token', refresh_token: credentials.refresh_token }),

  listFields: fieldLister(async (session, purpose) => {
    if (purpose === 'display') {
      // A linked person is a lead or a contact whatever new people become, and a converted lead is read on its contact: only a field both
      // objects have can be shown on either.
      const [leads, contacts] = await Promise.all([describeFields(session, 'lead'), describeFields(session, 'contact')]);
      const onContact = new Set(contacts.map((raw) => raw.name));
      const fields: CrmField[] = [];
      for (const raw of leads) {
        const { name, label } = raw;
        if (raw.deprecatedAndHidden === true || NOT_SHOWN.includes(raw.type) || name === 'Id' || !isFieldName(name) || !onContact.has(name)) continue;
        fields.push({ name, label: typeof label === 'string' && label ? label.slice(0, 200) : name, type: 'text' });
      }
      return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 1000);
    }
    const core = new Set<string>([...Object.values(CORE), 'MailingCity']);
    const fields: CrmField[] = [];
    for (const raw of await describeFields(session, createAs(session))) {
      if (raw.createable !== true || raw.calculated === true || raw.deprecatedAndHidden === true || !TEXT_TYPES.includes(raw.type)) continue;
      const { name, label } = raw;
      if (!isFieldName(name) || core.has(name)) continue;
      fields.push({ name, label: typeof label === 'string' && label ? label.slice(0, 200) : name, type: 'text' });
    }
    return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 500);
  }, aiFields),

  async findByPhone(session, e164) {
    const digits = e164.replace(/\D/g, '');
    const national = digits.slice(callingCodeLength(digits));
    // Salesforce looks for the number the way it was typed there: with the country code, without it, or with a 0 in front. It only finds
    // candidates; phoneMatch decides. A number typed without its country code is only 'possible': nobody is linked or added on it.
    const terms = national.length >= NATIONAL_MIN ? [digits, national, `0${national}`] : [digits];
    const left = attempts(session, true);
    let possible = false;
    for (const q of terms) {
      const rows = await search(session, q, 'PHONE', left);
      const having = (wanted: 'same' | 'possible') => rows.filter((row) => PHONES.some((name) => {
        const stored = row[name];
        return typeof stored === 'string' && phoneMatch(e164, stored) === wanted;
      }));
      const found = await choose(session, having('same'));
      if (found) return found;
      if (having('possible').length) possible = true;
    }
    return possible ? 'possible' : null;
  },

  async findByEmail(session, email) {
    const wanted = cleanEmail(email);
    if (!wanted) return null;
    const rows = await search(session, escapeSearch(wanted), 'EMAIL', attempts(session, false));
    return choose(session, rows.filter((row) => typeof row.Email === 'string' && row.Email.trim().toLowerCase() === wanted));
  },

  // A duplicate rule of the customer refuses the record ('already_exists'); it is never bypassed.
  async createRecord(session, values) {
    const object = createAs(session);
    const record: Record<string, string> = { ...values };
    // Salesforce insists on a last name.
    if (!record.LastName) {
      record.LastName = record.FirstName || record.MobilePhone;
      delete record.FirstName;
    }
    fit(object, record);
    if (object === 'lead') record.Company ||= NO_COMPANY;
    return { object, id: await insert(session, OBJECTS[object], object, record) };
  },

  async getRecord(session, object, id, fields) {
    if (fields.length > 50 || !fields.every(isFieldName)) throw new CrmError('rejected', 'bad_field');
    let row: Json;
    try {
      const { path, followed } = await livePerson(session, object, id);
      // A converted lead is read on its contact, which has no Status or Company: asked for, Salesforce refuses the whole read. They stay empty.
      const asked = followed ? fields.filter((name) => !LEAD_ONLY.has(name)) : fields;
      row = await salesforceCall(session, 'GET', `${path}?fields=${['Id', ...asked].join(',')}`);
    } catch (error) {
      if (error instanceof CrmError && error.code === 'record_not_found') return null;
      throw error;
    }
    return Object.fromEntries(fields.map((name) => {
      const value = row[name];
      return [name, typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null];
    }));
  },

  addNote: (session, object, id, note) => addTask(session, object, id, { subject: 'WhatsApp chat', text: note.text, at: note.at }),

  logCall: (session, object, id, call) => addTask(session, object, id,
    { subject: call.title, text: [call.recordingUrl, call.text].filter(Boolean).join('\n'), at: call.at }, {
      TaskSubtype: 'Call', CallType: call.direction === 'inbound' ? 'Inbound' : 'Outbound',
      CallDurationInSeconds: Math.max(0, Math.round(call.durationSeconds)), CallDisposition: call.completed ? 'Completed' : 'No answer',
    }),

  // The label is the organisation's own part of its address.
  // v2.1-k. A converted lead takes the change on its contact.
  async updateRecord(session, object, id, values) {
    if (!Object.keys(values).every(isFieldName)) throw new CrmError('rejected', 'bad_field');
    const { path, followed } = await livePerson(session, object, id);
    const record = { ...values };
    fit(followed || object === 'contact' ? 'contact' : 'lead', record);
    if (Object.keys(record).length) await salesforceCall(session, 'PATCH', path, record);
  },

  recordUrl({ externalLabel }, object, id) {
    const origin = externalLabel ? originOfLabel(externalLabel) : null;
    return origin && isSalesforceObject(object) && isIdOf(object, id) ? `${origin}/lightning/r/${OBJECTS[object]}/${id}/view` : null;
  },
};
