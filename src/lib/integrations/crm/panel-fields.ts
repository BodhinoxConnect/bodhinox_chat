// Which CRM fields fill the five rows beside the chat, per CRM and object (v2.1-h). No server imports.
//
// HubSpot's names were checked on its documentation (18 Dec 2026). The Zoho, Salesforce and LeadSquared names were not checked on a live
// account; a wrong one only hides its row.
import { stripBidi } from '@/lib/ui/bidi';
import type { CrmProvider } from './providers';

export interface CrmCoreRow { name: string | null; owner: string | null; stage: string | null; company: string | null; last_activity: string | null }
export const EMPTY_CORE: CrmCoreRow = { name: null, owner: null, stage: null, company: null, last_activity: null };
/** What the adapter's describeRecord turned ids into. */
export interface CrmDescribed { owner?: string | null; stage?: string | null }

interface Source {
  name: string[];
  owner?: string;
  /** The owner field holds an internal id: shown only when describeRecord names the person. */
  ownerIsId?: true;
  stage?: string;
  company?: string;
  lastActivity: string;
}

const SOURCES: Record<CrmProvider, Record<string, Source>> = {
  hubspot: {
    contact: { name: ['firstname', 'lastname'], owner: 'hubspot_owner_id', ownerIsId: true, stage: 'lifecyclestage', company: 'company', lastActivity: 'notes_last_updated' },
  },
  zoho: {
    lead: { name: ['Full_Name'], owner: 'Owner', stage: 'Lead_Status', company: 'Company', lastActivity: 'Last_Activity_Time' },
    contact: { name: ['Full_Name'], owner: 'Owner', company: 'Account_Name', lastActivity: 'Last_Activity_Time' },
  },
  salesforce: {
    lead: { name: ['Name'], owner: 'OwnerId', ownerIsId: true, stage: 'Status', company: 'Company', lastActivity: 'LastActivityDate' },
    contact: { name: ['Name'], owner: 'OwnerId', ownerIsId: true, lastActivity: 'LastActivityDate' },
  },
  leadsquared: {
    lead: { name: ['FirstName', 'LastName'], owner: 'OwnerIdName', stage: 'ProspectStage', company: 'Company', lastActivity: 'ProspectActivityDate_Max' },
  },
};

/** 'Contacts' and 'contact' are the same object. */
const sourceOf = (provider: CrmProvider, object: string): Source | undefined => {
  const name = object.toLowerCase().replace(/s$/, '');
  return Object.hasOwn(SOURCES[provider], name) ? SOURCES[provider][name] : undefined;
};

/** The fields to read for the five rows; none for an object we do not know. */
export function coreFieldNames(provider: CrmProvider, object: string): string[] {
  const source = sourceOf(provider, object);
  return source ? [...source.name, source.owner, source.stage, source.company, source.lastActivity].filter((f): f is string => !!f) : [];
}

// Control characters, and half characters, which PostgreSQL refuses.
const BAD = /[\p{Cc}\p{Cs}]/gu;
export const VALUE_MAX = 200;

/** One line of plain text, or null. A linked record or an owner gives its name; any other object, a list or nothing is null. */
export function cleanValue(value: unknown, max = VALUE_MAX): string | null {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as { name?: unknown }).name : value;
  if (typeof raw !== 'string' && typeof raw !== 'boolean' && !(typeof raw === 'number' && Number.isFinite(raw))) return null;
  // Cut before cleaning, so a very long answer costs nothing.
  const text = stripBidi(String(raw).slice(0, max * 4).replace(BAD, ' ')).trim();
  return [...text].slice(0, max).join('').trim() || null;
}

/** ISO, 'YYYY-MM-DD', 'YYYY-MM-DD HH:MM:SS' (read as UTC) or milliseconds; as ISO, or null. */
export function cleanDate(value: unknown): string | null {
  const text = cleanValue(value, 40);
  if (!text) return null;
  const at = /^\d{13}$/.test(text) ? new Date(Number(text))
    : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text) ? new Date(`${text.replaceAll(' ', 'T')}Z`)
      : /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(text) ? new Date(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2').replace(/(T[\d:.]+)$/, '$1Z')) : null;
  return at && Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

export function readCore(provider: CrmProvider, object: string, values: Record<string, unknown>, described: CrmDescribed = {}): CrmCoreRow {
  const source = sourceOf(provider, object);
  if (!source) return { ...EMPTY_CORE };
  const of = (field?: string) => (field ? cleanValue(values[field]) : null);
  const stage = of(source.stage);
  return {
    name: cleanValue(source.name.map((field) => of(field)).filter(Boolean).join(' ')),
    owner: cleanValue(described.owner) ?? (source.ownerIsId ? null : of(source.owner)),
    // A stage an admin made in HubSpot is stored as a number: hidden without its label.
    stage: cleanValue(described.stage) ?? (stage && /\p{L}/u.test(stage) ? stage : null),
    company: of(source.company),
    last_activity: cleanDate(values[source.lastActivity]),
  };
}

/** Where each CRM's own pages live. */
const RECORD_HOSTS: Record<CrmProvider, RegExp> = {
  hubspot: /^app(-[a-z]{2}\d)?\.hubspot\.com$/,
  zoho: /^crm\.zoho(\.(com|eu|in|com\.au|jp|sa)|cloud\.ca)$/,
  salesforce: /^([a-z0-9-]+\.){1,3}(my\.salesforce|lightning\.force)\.com$/,
  leadsquared: /^([a-z0-9-]+\.){1,2}leadsquared\.com$/,
};

/** The address when it is an https page of that CRM itself; null otherwise. */
export function safeRecordUrl(provider: CrmProvider, raw: string | null): string | null {
  if (!raw || raw.length > 500) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  return url.protocol === 'https:' && !url.username && !url.password && url.port === '' && RECORD_HOSTS[provider].test(url.hostname) ? url.href : null;
}
