// Zoho CRM (v2.1-e). A new person becomes a Lead; someone already there, as a Lead or a Contact, is linked and never changed.
import { callingCodeLength } from '@/lib/inbox/masking';
import { aiField, fieldLister, joinAiFields } from '../ai-fields';
import { cleanEmail } from '../field-map';
import { phoneMatch } from '../phone-match';
import type { CrmField } from '../providers';
import { CrmError, type CrmAdapter, type CrmAiField, type CrmRecord, type CrmSession } from '../types';
import { host, isId, isObject, moduleOf, rowsOf, zohoAuthorizeUrl, zohoCall, zohoExchange, zohoInsert, zohoRefresh, zohoUpdate, type ZohoObject } from './api';
import { dataCentreFromAccountsServer, requireZohoConfig, ZOHO_DATA_CENTRES, ZOHO_UPDATE_SCOPES, zohoStatus } from './config';

/**
 * Where a number usually is. WhatsApp numbers are mobiles, so we write Mobile. Zoho's phone search looks in every phone field, custom ones
 * included; when it returns someone these names cannot confirm, the module's own phone fields are read and asked for.
 */
const PHONES: Record<ZohoObject, readonly string[]> = {
  leads: ['Phone', 'Mobile'], contacts: ['Phone', 'Mobile', 'Home_Phone', 'Other_Phone'],
};
const EMAILS = ['Email', 'Secondary_Email'] as const;
/** Leads first. Zoho leaves converted leads out of a search, so those are found as their contact. */
const OBJECTS = ['leads', 'contacts'] as const;
/** The shortest national number phoneMatch accepts. */
const NATIONAL_MIN = 8;
const CORE = { first_name: 'First_Name', last_name: 'Last_Name', phone: 'Mobile', email: 'Email', company: 'Company', city: 'City' } as const;
/** Zoho refuses the whole lead when one of these is longer. */
const LENGTHS: Record<string, number> = { First_Name: 40, Last_Name: 80, Company: 200, City: 100 };
const EMAIL_MAX = 100;
// Number fields are left out: Zoho refuses text in them, and the framework sends text.
// Website, email and phone fields are left out too: Zoho checks their form, and the framework cannot.
const TEXT_TYPES: readonly unknown[] = ['text', 'textarea'];
/** Zoho's longest single-line text. A chosen field gets no more, so one long value cannot refuse the whole lead. */
const CUSTOM_MAX = 255;
/** Zoho takes at most 50 names in `fields`; two are id and Created_Time. */
const SEARCH_FIELDS_MAX = 48;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
const FIELDS_PER_READ = 50;

type Row = Record<string, unknown>;

/** By whole characters, so an emoji is never cut in half. */
const cut = (value: string, max: number) => [...value].slice(0, max).join('');

/** The oldest of the records that really match. */
function oldest(object: ZohoObject, rows: Row[]): CrmRecord | null {
  const time = (row: Row) => Date.parse(String(row.Created_Time)) || Number.MAX_SAFE_INTEGER;
  const found = rows.filter((row): row is Row & { id: string } => isId(row.id))
    .sort((a, b) => time(a) - time(b) || a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  return found.length ? { object, id: found[0].id, ...(found.length > 1 ? { several: true } : {}) } : null;
}

/** Zoho answers a search it cannot run, such as one asking for a field the organisation does not have, this way. */
const unsearchable = (answer: { status: number; json: Record<string, unknown> | null }) =>
  answer.status === 400 && (answer.json?.code === 'INVALID_DATA' || answer.json?.code === 'INVALID_QUERY');

/**
 * Zoho's search is a GET, so the number or address is part of the URL. It travels over https to the customer's own CRM, and crmFetch never
 * logs an address.
 */
const search = (session: CrmSession, object: ZohoObject, by: Record<string, string>, names: readonly string[], pass: number[] = []) =>
  zohoCall(session, 'GET', `/${moduleOf(object)}/search?${new URLSearchParams({
    // Zoho's default is approved records only, which leaves out a web-form lead waiting for review and would add that person twice.
    ...by, approved: 'both', fields: ['id', ...names.slice(0, SEARCH_FIELDS_MAX), 'Created_Time'].join(','), per_page: '50',
  })}`,
    undefined, pass);

/** Zoho refuses the whole record over one value that is too long. */
function fit(record: Record<string, string>): void {
  const core = new Set<string>(Object.values(CORE));
  for (const name of Object.keys(record)) if (record[name]) record[name] = cut(record[name], LENGTHS[name] ?? (core.has(name) ? record[name].length : CUSTOM_MAX));
  if (record.Email && (!cleanEmail(record.Email) || record.Email.length > EMAIL_MAX)) delete record.Email;
}

function recordPath(object: string, id: string): string {
  const zohoModule = moduleOf(object);
  if (!zohoModule || !isId(id)) throw new CrmError('rejected', 'bad_record');
  return `/${zohoModule}/${id}`;
}

/** Every phone field of the module, custom ones included. */
async function phoneFields(session: CrmSession, object: ZohoObject): Promise<readonly string[]> {
  const names = rowsOf(await zohoCall(session, 'GET', `/settings/fields?module=${moduleOf(object)}`), 'fields')
    .filter((raw) => raw.data_type === 'phone' && typeof raw.api_name === 'string' && NAME.test(raw.api_name)).map((raw) => raw.api_name as string);
  return names.length ? names : PHONES[object];
}

const phoneOf = (row: Row, name: string) => (typeof row[name] === 'string' ? (row[name] as string).trim() : '');

/** 'YYYY-MM-DDTHH:mm:ss+00:00': Zoho's form has no milliseconds. */
const zohoTime = (at: Date) => at.toISOString().replace(/\.\d{3}Z$/, '+00:00');

/** The six core details have their own way there; Mailing_City is a contact's City. */
const NOT_FOR_AI: ReadonlySet<string> = new Set([...Object.values(CORE), 'Mailing_City']);
const AI_TYPES: Record<string, CrmAiField['type']> = { text: 'text', textarea: 'text', picklist: 'choice', date: 'date' };
/**
 * v3.4-e. Zoho's guide: a pick list takes the option as text, a date yyyy-MM-dd. Zoho adds an option it does not know, so only options in use
 * count. One whose shown name differs from its actual one is left out: a write takes the shown name, and what a read gives back is not
 * documented. '-None-' is Zoho's word for empty. Multi-select, owner and user fields have their own types, which are not in the list.
 */
async function aiFields(session: CrmSession): Promise<CrmAiField[]> {
  const perObject = await Promise.all(OBJECTS.map(async (object) =>
    rowsOf(await zohoCall(session, 'GET', `/settings/fields?module=${moduleOf(object)}`), 'fields').map((raw) => {
      const type = typeof raw.data_type === 'string' && Object.hasOwn(AI_TYPES, raw.data_type) ? AI_TYPES[raw.data_type] : null;
      if (!type || raw.visible !== true || raw.read_only === true || raw.field_read_only === true) return null;
      if (!isObject(raw.operation_type) || raw.operation_type.api_update !== true) return null;
      if (typeof raw.api_name !== 'string' || !NAME.test(raw.api_name) || NOT_FOR_AI.has(raw.api_name)) return null;
      const options = (Array.isArray(raw.pick_list_values) ? raw.pick_list_values.filter(isObject) : [])
        .filter((o) => o.type === 'used' && o.display_value === o.actual_value && o.display_value !== '-None-').map((o) => ({ value: o.display_value }));
      return aiField(object, raw.api_name, raw.field_label, type, { options });
    })));
  return joinAiFields(perObject.flat());
}

export const zohoAdapter: CrmAdapter = {
  provider: 'zoho',
  auth: 'oauth',
  // Zoho's documents do not mention a code challenge for a server-based client. What protects the sign-in here is the signed state bound to
  // the admin's session and workspace, used once, plus the client secret.
  usesPkce: false,
  status: (env) => zohoStatus(env),
  stateSecret: () => requireZohoConfig().clientSecret,
  hostAllowed: host.hostAllowed,
  coreFields: CORE,
  lastNameRequired: true,
  redirectUri: () => requireZohoConfig().redirectUri,
  // v2.1-k: { chat_link: true } asks for the change access the chat-link field needs; no body is an ordinary sign-in.
  parseConnectOptions(raw) {
    if (raw === undefined) return undefined;
    if (!isObject(raw) || Object.keys(raw).some((key) => key !== 'chat_link') || (raw.chat_link !== undefined && typeof raw.chat_link !== 'boolean'))
      throw new CrmError('rejected', 'invalid_options');
    return raw.chat_link ? { chat_link: '1' } : undefined;
  },
  chatLinkScopes: ZOHO_UPDATE_SCOPES,
  authorizeUrl: zohoAuthorizeUrl,
  // The data centre is checked first: with a forged one, the code and the client secret never leave.
  exchangeCode: async ({ code, redirectUri, params, options }) =>
    zohoExchange(dataCentreFromAccountsServer(params.get('accounts-server')), code, redirectUri, options?.chat_link === '1'),
  refresh: zohoRefresh,

  listFields: fieldLister(async (session, purpose) => {
    if (purpose === 'display') {
      // A linked person may be a lead or a contact: only a field both modules have can be shown on either.
      const [leads, contacts] = await Promise.all(OBJECTS.map(async (object) =>
        rowsOf(await zohoCall(session, 'GET', `/settings/fields?module=${moduleOf(object)}`), 'fields').filter((raw) => raw.visible === true)));
      const onContact = new Set(contacts.map((raw) => raw.api_name));
      const fields: CrmField[] = [];
      for (const raw of leads) {
        const name = raw.api_name;
        if (typeof name !== 'string' || !NAME.test(name) || !onContact.has(name)) continue;
        fields.push({ name, label: typeof raw.field_label === 'string' && raw.field_label ? raw.field_label.slice(0, 200) : name, type: 'text' });
      }
      return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 1000);
    }
    const core = new Set<string>(Object.values(CORE));
    const fields: CrmField[] = [];
    for (const raw of rowsOf(await zohoCall(session, 'GET', '/settings/fields?module=Leads'), 'fields')) {
      if (!TEXT_TYPES.includes(raw.data_type) || raw.visible !== true || raw.read_only === true || raw.field_read_only === true) continue;
      if (!isObject(raw.operation_type) || raw.operation_type.api_create !== true) continue;
      const name = raw.api_name;
      if (typeof name !== 'string' || !NAME.test(name) || core.has(name)) continue;
      fields.push({ name, label: typeof raw.field_label === 'string' && raw.field_label ? raw.field_label.slice(0, 200) : name, type: 'text' });
    }
    return fields.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 500);
  }, aiFields),

  async findByPhone(session, e164) {
    const digits = e164.replace(/\D/g, '');
    const national = digits.slice(callingCodeLength(digits));
    // People type numbers with or without the country code. Zoho only finds candidates; phoneMatch decides. A number typed without its
    // country code is only 'possible' (it may be somebody in another country): nobody is linked on it, but nobody is added either.
    const tries = national.length >= NATIONAL_MIN ? [digits, national] : [digits];
    const known: Partial<Record<ZohoObject, readonly string[]>> = {};
    const allPhones = async (object: ZohoObject) => (known[object] ??= await phoneFields(session, object));
    const having = (rows: Row[], names: readonly string[], wanted: 'same' | 'possible') =>
      rows.filter((row) => names.some((name) => phoneMatch(e164, phoneOf(row, name)) === wanted));
    const match = (object: ZohoObject, rows: Row[], names: readonly string[]) => oldest(object, having(rows, names, 'same'));
    let possible = false;
    for (const object of OBJECTS) for (const phone of tries) {
      let names = PHONES[object];
      // A refused search throws. Read as "nobody found" it would add the person twice.
      let answer = await search(session, object, { phone }, names, [400]);
      if (answer.status === 400) {
        // Most likely a field this organisation does not have: ask again with the ones it has.
        if (!unsearchable(answer)) throw new CrmError('rejected', 'rejected');
        names = await allPhones(object);
        answer = await search(session, object, { phone }, names);
      }
      let rows = rowsOf(answer);
      let found = match(object, rows, names);
      if (!found && having(rows, names, 'possible').length) possible = true;
      else if (!found && rows.length) {
        // Zoho found someone by a phone field we did not read, such as a custom "WhatsApp number".
        const all = await allPhones(object);
        if (all.some((name) => !names.includes(name))) {
          names = all;
          rows = rowsOf(await search(session, object, { phone }, names));
          found = match(object, rows, names);
        }
        // Someone Zoho matched whose numbers we cannot see (hidden from the API, or past the 48 fields we may ask for): adding them again
        // would make a second lead. An admin decides.
        if (!found && rows.some((row) => isId(row.id) && !names.some((name) => phoneOf(row, name)))) throw new CrmError('rejected', 'unverified_match');
      }
      if (found) return found;
      if (having(rows, names, 'possible').length) possible = true;
    }
    return possible ? 'possible' : null;
  },

  async findByEmail(session, email) {
    const wanted = email.toLowerCase();
    for (const object of OBJECTS) {
      let names: readonly string[] = EMAILS;
      let answer = await search(session, object, { email }, names, [400]);
      // Perhaps the organisation has no Secondary_Email: ask again for Email alone, so that is never read as "nobody".
      if (unsearchable(answer)) answer = await search(session, object, { email }, (names = ['Email']), [400]);
      if (answer.status === 400) {
        // Zoho refuses some characters in an address it could not hold either.
        if (unsearchable(answer)) continue;
        throw new CrmError('rejected', 'rejected');
      }
      const found = oldest(object, rowsOf(answer).filter((row) => names.some((name) => {
        const stored = row[name];
        return typeof stored === 'string' && stored.trim().toLowerCase() === wanted;
      })));
      if (found) return found;
    }
    return null;
  },

  // A plain insert after the lookup, never Zoho's /upsert: that would overwrite a record the customer already has. No `trigger` is sent, so
  // the customer's own Zoho workflows run as for any new lead.
  async createRecord(session, values) {
    const lead: Record<string, string> = { ...values };
    // Zoho insists on a last name.
    if (!lead.Last_Name) {
      lead.Last_Name = lead.First_Name || lead.Mobile;
      delete lead.First_Name;
    }
    fit(lead);
    return { object: 'leads', id: await zohoInsert(session, '/Leads', lead) };
  },

  async getRecord(session, object, id, fields) {
    const path = recordPath(object, id);
    if (fields.length > FIELDS_PER_READ || fields.some((name) => !/^[A-Za-z0-9_$]{1,100}$/.test(name))) throw new CrmError('rejected', 'bad_field');
    const query = fields.length ? `?${new URLSearchParams({ fields: fields.join(',') })}` : '';
    const [row] = rowsOf(await zohoCall(session, 'GET', `${path}${query}`, undefined, [404]).then((a) => (a.status === 404 ? { status: 204, json: null } : a)));
    if (!row) return null;
    const text = (value: unknown): string | null => {
      // An owner or a linked record: its name.
      if (isObject(value)) return typeof value.name === 'string' ? value.name : null;
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null;
    };
    return Object.fromEntries(fields.map((name) => [name, text(row[name])]));
  },

  async addNote(session, object, id, note) {
    return { id: await zohoInsert(session, `${recordPath(object, id)}/Notes`, {
      Note_Title: `${note.at.toISOString().slice(0, 16).replaceAll('T', ' ')} UTC`, Note_Content: note.text,
      Parent_Id: { module: { api_name: moduleOf(object) }, id },
    }) };
  },

  // The forms of What_Id, Who_Id and the hh:mm duration come from an older Zoho article: check them on a test organisation before v2.1-j.
  // Zoho has no "not answered" for an outbound call and refuses a zero duration, so an unanswered one is sent as one minute and its
  // description starts with "Not answered" (v2.1-j: keep this).
  async logCall(session, object, id, call) {
    recordPath(object, id);
    const missed = call.direction === 'inbound' && !call.completed;
    const unanswered = call.direction === 'outbound' && !call.completed;
    const minutes = Math.max(1, Math.ceil(call.durationSeconds / 60));
    // Zoho refuses a call that ends in the future, which rounding up to whole minutes can cause.
    const start = missed ? call.at : new Date(Math.min(call.at.getTime(), Date.now() - minutes * 60_000));
    const two = (n: number) => String(n).padStart(2, '0');
    const text = [unanswered ? 'Not answered' : '', call.text, call.recordingUrl].filter(Boolean).join('\n');
    return { id: await zohoInsert(session, '/Calls', {
      Subject: cut(call.title, 255), Call_Type: missed ? 'Missed' : call.direction === 'inbound' ? 'Inbound' : 'Outbound',
      Call_Start_Time: zohoTime(start),
      ...(missed ? {} : { Call_Duration: `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}` }),
      ...(text ? { Description: text } : {}),
      ...(object === 'leads' ? { What_Id: { id }, $se_module: 'Leads' } : { Who_Id: { id } }),
    }) };
  },

  // v2.1-k. Needs ZOHO_UPDATE_SCOPES (a sign-in for the chat link): without them Zoho answers not_allowed.
  async updateRecord(session, object, id, values) {
    const path = recordPath(object, id), record = { ...values };
    fit(record);
    // A contact has no Company (that is its account) and calls its city Mailing_City (Zoho's standard names; to confirm on a live account).
    if (object === 'contacts') {
      if (record.City) record.Mailing_City = record.City;
      delete record.City;
      delete record.Company;
    }
    if (Object.keys(record).length) await zohoUpdate(session, path, record);
  },

  recordUrl(connection, object, id) {
    const [code, org] = connection.externalAccountId.split(':');
    const dc = ZOHO_DATA_CENTRES.find((row) => row.code === code);
    const zohoModule = moduleOf(object);
    return dc && isId(org) && zohoModule && isId(id) ? `${dc.web}/crm/org${org}/tab/${zohoModule}/${id}` : null;
  },
};
