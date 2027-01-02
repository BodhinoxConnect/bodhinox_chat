// A06 (127), "Flows as a file", behind FLOW_FILES_ENABLED (extra-steps-flag.ts): save chosen flows to a JSON file and load it,
// here or in another workspace. No code ever reads two workspaces: the file is the only way between them.
//
//   { format: 'bodhinox-flows', version: 1, flows: [{ name, description, channel, triggers: [{ type, settings }], entry,
//     steps: [{ key, type, x, y, settings }], settings, notes: [{ text, x, y }], number? }] }
//
// flow-file-refs.ts says what each field holds. Saving and loading walk the same list with the same cleaning, so what may not be
// in a file is also not taken from one that was changed by hand:
//   a thing of the workspace   { ref: 'tag', name: 'VIP' }, never its id; looked up again by kind and exact name when loading.
//   something left out         { left_out: 'value', kept?: 'the part that stays' }; becomes an empty field and a line in `missing`.
//   a custom field in a text   {{custom:<encoded name>}} instead of {{custom.<id>}}.
//   a workspace field          {{workspace.<key>}} as it is; one this workspace does not have is a line in `missing`.
// Whatever still looks like one of our ids, or is an address of our own storage, is taken out of every text.
//
// Every line in `missing` that a flow would run without also becomes a mark in the loaded config (to-fill.ts): the flow cannot go live before a
// member fills it in or says that it may stay empty. A draft that still has marks is saved with them.
//
// A loaded flow is always a new draft: no test numbers, no number, no version, no run. The file's content is never logged.
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';

import { tenantOf } from '@/lib/audience/http';
import type { AccountContext } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { areaRole } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';
import type { RouteArea } from '@/lib/auth/route-areas';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { instagramEnabled, instagramSharedPostTriggerEnabled } from '@/lib/instagram/config';
import { googleSheetsEnabled } from '@/lib/integrations/google-sheets/config';
import { secretAttributeKeys } from '@/lib/workspace/attributes';
import { apiNodeUsesSecrets, canonicalJson } from './api-request';
import { isOwnScope } from '@/lib/channels/capabilities';
import { ownScopeRefusal } from './channel-section';
import { flowTriggerGatedOff } from './contact-event-start';
import { triggersForChannel } from './copy-to-channel';
import { flowStepGatedOff } from './extra-steps-flag';
import { validEntryLimit } from './fallback';
import { FLOW_FILE_FORMAT, FLOW_FILE_LIMITS, FLOW_FILE_VERSION, LEFT_OUT_KINDS, NOTE_FIELDS, REF_KINDS, SETTINGS_FIELDS, STEP_FIELDS, TIMING_FIELDS, TRIGGER_FIELDS, type LeftOutKind, type RefKind, type Spec } from './flow-file-refs';
import { effectiveTriggers } from './flow-triggers';
import { isImplementedNodeType } from './node-registry';
import { openToFill, withToFill } from './to-fill';
import { CANVAS_NOTE_LIMITS, FLOW_TRIGGER_LIMITS, makesDiscountCodes, type FlowTriggerType } from './types';
import { smsTemplatesFor } from './versions';

export { FLOW_FILE_LIMITS };

export type FlowFileErrorCode = 'invalid_request' | 'flow_not_found' | 'too_many_flows' | 'too_many_steps' | 'file_too_large' | 'invalid_file' | 'wrong_format'
  | 'unsupported_version' | 'unknown_step' | 'unknown_trigger' | 'step_not_enabled' | 'trigger_not_enabled' | 'setting_not_enabled' | 'channel_not_available'
  | 'secret_needs_admin' | 'discount_code_needs_admin' | 'already_loaded' | 'cannot_be_saved';
const STATUS: Partial<Record<FlowFileErrorCode, number>> = { flow_not_found: 404, file_too_large: 413, channel_not_available: 409, already_loaded: 409, cannot_be_saved: 409, secret_needs_admin: 403, discount_code_needs_admin: 403 };

/** `detail`: what the screen needs to say it, never content of a flow besides its name. */
export class FlowFileError extends Error {
  readonly status: number;
  constructor(readonly code: FlowFileErrorCode, readonly detail: Record<string, string | number> = {}) {
    super(code);
    this.name = 'FlowFileError';
    this.status = STATUS[code] ?? 400;
  }
}

/** One thing to fill in after loading. `trigger` or `step` says where; both null: the flow itself. */
export interface MissingItem {
  trigger: string | null;
  step: string | null;
  step_type: string | null;
  /** Path in the step's or trigger's settings, for example `headers.0.value`: the key of its mark. For an entry of a list of things, the list. */
  field: string;
  kind: RefKind | LeftOutKind;
  /** The name in the file of a thing that was looked up; null when it was left out. */
  name: string | null;
  reason: 'no_match' | 'several_matches' | 'left_out';
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value: Json, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

// ------------------------------------------------------------ cleaning, the same in both directions

/** Our ids, with or without dashes. */
const ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
const hasId = (value: string) => value.search(ID) >= 0;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Characters PostgreSQL's JSON refuses, or no text needs. */
const badCharacters = (value: string) => CONTROL.test(value) || LONE_SURROGATE.test(value);
/** At most `max` characters, without half an emoji at the end. */
const cut = (value: string, max: number) => plain(value.slice(0, max));
const plain = (value: string) => (badCharacters(value) ? value.replace(new RegExp(CONTROL, 'g'), '').replace(new RegExp(LONE_SURROGATE, 'g'), '') : value);

const hostOf = (address: string | undefined) => { try { return address ? new URL(address).host : ''; } catch { return ''; } };
let known: { env: string; app: string[]; store: string; inText: RegExp } | undefined;
/** `app`: the app's address and its short one for links: every page there is this workspace's or this app's (a booking page, an invitation, a file).
 *  `inText`: those hosts in a text, also without https://. `store`: our storage. Kept, because a big file asks a million times. */
function ourHosts() {
  const from = [process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL, process.env.CHAT_LINK_BASE_URL, process.env.S3_ENDPOINT], env = from.join('\n');
  if (known?.env === env) return known;
  const app = from.slice(0, 2).map(hostOf).filter(Boolean), any = app.map((host) => host.replace(/[^\w]/g, '\\$&')).join('|') || '(?!)';
  return known = { env, app, store: hostOf(from[2]), inText: new RegExp(`(?<![\\w.@-])(?:${any})(?![\\w-]|\\.\\w)(?:[:/?#][^\\s"'<>]*)?`, 'gi') };
}
/** An address whose host needs no reading by `URL`: a million of those take seconds. */
const PLAIN_ADDRESS = /^https?:\/\/((?:[a-z\d-]+\.)+[a-z-]+)((?:[/?#][^]*)?)$/i;
/** What an address of a file, page or route of this app or its storage leaves out; null for any other. */
function ownAddress(value: string): LeftOutKind | null {
  if (/^\/api\/|\/api\/media\//i.test(value)) return 'file';
  // Whole only when it is sent; read as a path it would seem to be ours.
  if (value.startsWith('{{')) return null;
  try {
    const easy = PLAIN_ADDRESS.exec(value), url = easy ? { host: easy[1].toLowerCase(), pathname: easy[2] } : new URL(value.replaceAll('\\', '/'), appOrigin()), host = url.host.replace(/\.(?=:|$)/, '');
    const { app, store } = ourHosts();
    if (app.includes(host)) return /^\/api(\/|$)/i.test(url.pathname) ? 'file' : 'address';
    return store && (host === store || host.endsWith(`.${store}`)) ? 'file' : null;
  } catch { return null; }
}

const ADDRESS_IN_TEXT = /https?:\/\/[^\s"'<>]+|\/api\/media\/[^\s"'<>]*|(?<![\w./:-])\/api\/[^\s"'<>]+/gi;
/** A text without our ids and own addresses, and what was taken out. */
function scrub(value: string): { text: string; lost: LeftOutKind | null } {
  let lost: LeftOutKind | null = null;
  const own = (address: string) => { const kind = ownAddress(address); if (kind) lost ??= kind; return kind ? '' : address; };
  let text = plain(value).replace(ADDRESS_IN_TEXT, own).replace(ourHosts().inText, (address) => own(`https://${address}`) && address);
  // What is left on both sides of an id may be one too; a text made of nothing else is dropped.
  for (let round = 0; hasId(text); round++) { lost ??= 'id'; text = round < 5 ? text.replace(ID, '') : ''; }
  return { text, lost };
}

/** Longer than any address a browser takes; also keeps the checks below fast. */
const MAX_ADDRESS = 2048;
/** Names of a value that opens something for whoever has it. SECRET_NAME: anywhere in the name; SECRET_WORD: one of its words; SECRET_WHOLE: the whole
 *  name, because `country_code` and `coupon_code` are none. */
const SECRET_NAME = /token|signature|secret|passw|passphrase|credential|(?:api|access|auth|app|private|shared|account|client|license|subscription|master)key|(?:auth|access|login|invite|verification|activation|reset)code/;
const SECRET_WORD = new Set(['key', 'auth', 'oauth', 'authorization', 'sig', 'hmac', 'jwt', 'pwd', 'pass', 'otp', 'bearer', 'creds']);
const SECRET_WHOLE = new Set(['code', 'sign', 'pin', 'session', 'sessionid', 'sid', 'ticket']);
/** Whether an address carries its own key. Cut into its parts first: one pattern over the whole address takes minutes for a file made to be slow. */
const hasKey = (address: string) => address.split(/[?&#;]/).slice(1).some((part) => {
  const end = part.indexOf('=');
  if (end < 1) return false;
  let name = part.slice(0, end);
  if (name.includes('%')) try { name = decodeURIComponent(name); } catch { /* as it is */ }
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z\d]+/).filter(Boolean), all = words.join('');
  return SECRET_NAME.test(all) || SECRET_WHOLE.has(all) || words.some((word) => SECRET_WORD.has(word));
});
/** A public https address as it is (also one that begins with a placeholder), or why it is left out. */
function cleanUrl(value: string): { text: string; lost: LeftOutKind | null } {
  const text = plain(value).trim();
  if (!text) return { text, lost: null };
  if (text.length > MAX_ADDRESS) return { text: '', lost: 'address' };
  const ours = ownAddress(text);
  if (ours) return { text: '', lost: ours };
  const start = /^\{\{[^{}]*\}\}/.test(text) || /^https:\/\/[^/?#@\\\s]+([/?#]|$)/i.test(text);
  return start && !hasId(text) && !hasKey(text) ? { text, lost: null } : { text: '', lost: 'address' };
}

/** What an API step replaces when it runs (api-request.ts); anything else in braces is no placeholder. */
const PLACEHOLDER = /\{\{\s*((?:vars|contact|workspace)\.[a-zA-Z0-9_]+)\s*\}\}/g;
const VERSION = /^v\d{1,3}$/i;
/** Whether a part of an address looks like a key or an id and not like a word: people paste web hooks with the key in the path. */
function looksSecret(part: string): boolean {
  const rest = part.replace(PLACEHOLDER, '');
  if (hasId(part) || /[:@=%{}]/.test(rest)) return true;
  if (/^v\d{1,3}\.\d{1,3}$/i.test(rest)) return false;
  const words = rest.split(/[-_.~]/).filter((w) => !VERSION.test(w)), all = words.join('');
  return words.some((w) => w.length >= 24) || /\d{5}/.test(all) || (/\d/.test(all) && /\p{L}/u.test(all));
}
/** After such a part comes the key of a web hook, also one of letters only. */
const HOOK = /^(?:(?:web-?)?hooks?|catch)$/i;
/** Method, host and path only; the path ends before the first part that looks like a key. */
function cleanApiUrl(value: string): { text: string; lost: LeftOutKind | null } {
  const typed = plain(value).trim();
  if (!typed) return { text: '', lost: null };
  if (typed.length > MAX_ADDRESS) return { text: '', lost: 'address' };
  const ours = ownAddress(typed);
  if (ours) return { text: '', lost: ours };
  const whole = typed.replace(PLACEHOLDER, '{{$1}}');
  const parts = /^(https?):\/\/(?:[^/?#\\]*@)?((?:[a-z0-9.-]|\{\{(?:vars|contact|workspace)\.[a-z0-9_]+\}\})+(?::\d{1,5})?)(\/[^?#\\\s]*)?(?=[?#\\\s]|$)/i.exec(whole);
  if (!parts || hasId(parts[2])) return { text: '', lost: 'address' };
  const path: string[] = [];
  for (const part of (parts[3] ?? '').split('/')) {
    if (looksSecret(part) || (part && HOOK.test(path.at(-1) ?? ''))) break;
    path.push(part);
  }
  const text = `${parts[1].toLowerCase()}://${parts[2]}${path.join('/')}`;
  return { text, lost: text === whole ? null : 'value' };
}
const cleanApiName = (value: string) => {
  const name = plain(value).trim().split(/[\s:=]/)[0].slice(0, 100);
  if (hasId(name) || /[@%{}]/.test(name)) return '';
  return name.split(/[-_.~]/).some((w) => w.length >= 24 || /\d{9,}/.test(w) || (w.length >= 8 && /\d/.test(w) && /[a-z]/i.test(w))) ? '' : name;
};

// ------------------------------------------------------------ the walk

type Found = { id: string } | { reason: MissingItem['reason'] };
interface Walk {
  load: boolean;
  /** Saving: a thing's name by its id. */
  nameOf(kind: RefKind, id: string): string | undefined;
  /** Saving: whether this flow is in the file too. */
  inFile?(id: string): boolean;
  /** Saving: the fields still to fill in (to-fill.ts). */
  open?: ReadonlySet<string>;
  /** Loading: this workspace's thing with that name (`parent`: the pipeline of a stage, '' when it has none, or the type of a custom field when only one will do; `outside`: a flow that is not in the file). */
  find(kind: RefKind, name: string, parent?: string, outside?: boolean): Found;
  step(key: string): string;
  token(value: string): string;
  missing(item: Pick<MissingItem, 'field' | 'kind' | 'name' | 'reason'>): void;
}

const CUSTOM_BY_ID = /\{\{custom\.([0-9a-f-]{36})(\|[^{}|]{0,100})?\}\}/gi;
const CUSTOM_BY_NAME = /\{\{custom:([^{}|]{1,2000})(\|[^{}|]{0,100})?\}\}/g;
const WORKSPACE_FIELD = /\{\{\s*workspace\.([a-zA-Z0-9_]+)\s*\}\}/g;
/** Loading: a field of the workspace that is not here would leave an empty place in what the customer reads. */
function lookUpWorkspaceFields(text: string, path: string, w: Walk): string {
  if (w.load) for (const key of new Set([...text.matchAll(WORKSPACE_FIELD)].map(([, key]) => key))) {
    const found = w.find('workspace_field', key);
    if ('reason' in found) w.missing({ field: path, kind: 'workspace_field', name: cut(key, 200), reason: found.reason });
  }
  return text;
}
const fallbackText = (part: string | undefined) => (part ?? '').slice(1).trim();
const marker = (kind: LeftOutKind | RefKind, kept?: string) => ({ left_out: kind, ...(kept ? { kept } : {}) });
const kindOf = (value: unknown): LeftOutKind | RefKind =>
  ([...LEFT_OUT_KINDS, ...REF_KINDS] as readonly string[]).includes(String(value)) ? (value as LeftOutKind | RefKind) : 'id';
const refOf = (value: unknown, kind: RefKind): string | null =>
  isObject(value) && own(value, 'ref') === kind && typeof own(value, 'name') === 'string' && (value.name as string).trim() ? (value.name as string) : null;
const emptyOf = (spec: Spec): unknown => {
  if (spec.k === 'omit') return spec.empty;
  if (spec.k === 'ref') return spec.opt ? undefined : '';
  return spec.k === 'text' || spec.k === 'url' || spec.k === 'apiUrl' || spec.k === 'apiName' ? '' : undefined;
};
/** What a field still to fill in says about itself when it is saved again. */
const kindIn = (spec: Spec): LeftOutKind | RefKind => (spec.k === 'omit' || spec.k === 'ref' ? spec.kind : spec.k === 'list' ? kindIn(spec.of) : spec.k === 'url' ? 'address' : 'value');

function walkText(value: string, path: string, w: Walk): unknown {
  if (!value) return '';
  let lost: LeftOutKind | null = null, text = value;
  if (!w.load) text = value.replace(CUSTOM_BY_ID, (_, id: string, fallback?: string) => {
    const name = w.nameOf('field', id);
    if (name) return `{{custom:${encodeURIComponent(name).replace(/[~*'()!]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}${fallback ?? ''}}}`;
    lost = 'id';
    return fallbackText(fallback);
  });
  // Names without a match go first and the text is cleaned after them, so no id can come together from pieces; the ids found are put in last.
  const byName = (last = false) => text.replace(CUSTOM_BY_NAME, (whole, encoded: string, fallback?: string) => {
    let name = '';
    try { name = decodeURIComponent(encoded); } catch { /* no such name */ }
    if (badCharacters(name)) name = '';
    const found = w.find('field', name);
    if ('id' in found) return last ? `{{custom.${found.id}${fallback ?? ''}}}` : whole;
    w.missing({ field: path, kind: 'field', name: cut(name, 200), reason: found.reason });
    return fallbackText(fallback);
  });
  for (let round = 0, before; before !== text; round++) {
    before = text;
    const clean = scrub(w.load ? byName() : text);
    lost ??= clean.lost;
    text = round < 5 ? clean.text : '';
  }
  if (!w.load) return lost ? marker(lost, text) : text;
  text = byName(true);
  if (lost) w.missing({ field: path, kind: lost, name: null, reason: 'left_out' });
  return lookUpWorkspaceFields(text, path, w);
}

function walkRef(spec: Extract<Spec, { k: 'ref' }>, value: unknown, beside: Json, path: string, w: Walk): unknown {
  if (spec.prefix && typeof value === 'string' && !value.startsWith(spec.prefix)) return walkText(value, path, w);
  if (!w.load) {
    if (typeof value !== 'string' || !value) return value === '' && !spec.opt ? '' : undefined;
    const name = scrub(w.nameOf(spec.kind, spec.prefix ? value.slice(spec.prefix.length) : value) ?? '').text;
    return name.trim() ? { ref: spec.kind, name, ...(spec.kind === 'flow' && !w.inFile?.(value) ? { outside: true } : {}) } : marker(spec.kind);
  }
  if (value === undefined) return undefined;
  if (value === null || value === '') return emptyOf(spec);
  const name = refOf(value, spec.kind);
  let found: Found = { reason: 'left_out' };
  if (name !== null) {
    let parent = spec.type;
    if (spec.within) {
      const pipeline = refOf(own(beside, spec.within), 'pipeline');
      const up = pipeline === null ? null : w.find('pipeline', pipeline);
      parent = up && 'id' in up ? up.id : '';
    }
    found = w.find(spec.kind, name, parent, (value as Json).outside === true);
  }
  if ('id' in found) return `${spec.prefix ?? ''}${found.id}`;
  w.missing({ field: path, kind: spec.kind, name: name === null ? null : cut(name, 200), reason: found.reason });
  return emptyOf(spec);
}

const hasContent = (value: unknown) => (typeof value === 'string' ? value.trim() !== '' : Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null);

/** One field in the other form; undefined leaves it away. */
function walk(spec: Spec, value: unknown, beside: Json, path: string, w: Walk): unknown {
  if (spec.k === 'pick') return walk(spec.by(beside, value), value, beside, path, w);
  if (spec.k === 'drop') return undefined;
  // Saving a draft that still has something to fill in: said again in the file, also when the object around it is gone.
  if (w.open?.has(path)) {
    const now = walk(spec, value, beside, path, { ...w, open: undefined });
    if (spec.k === 'list') return [...(Array.isArray(now) ? now : []), marker(kindIn(spec))];
    const kept = isObject(now) ? own(now, 'kept') : now;
    return marker(kindIn(spec), (spec.k === 'text' || spec.k === 'apiUrl') && typeof kept === 'string' ? kept : undefined);
  }
  if (spec.k === 'obj' && value === undefined && w.open && [...w.open].some((open) => open.startsWith(`${path}.`))) value = {};
  if (spec.k === 'unknown') {
    if (w.load) throw new FlowFileError('invalid_file', { field: path });
    return undefined;
  }
  if (spec.k === 'ref' && !(w.load && isObject(value) && Object.hasOwn(value, 'left_out'))) return walkRef(spec, value, beside, path, w);
  let noted = false;
  if (w.load && isObject(value) && Object.hasOwn(value, 'left_out')) {
    w.missing({ field: path, kind: kindOf(value.left_out), name: null, reason: 'left_out' });
    noted = true;
    if (!['text', 'apiUrl'].includes(spec.k) || typeof own(value, 'kept') !== 'string') return emptyOf(spec);
    value = value.kept;
  }
  if (spec.k === 'omit') {
    if (!hasContent(value)) return w.load ? spec.empty : undefined;
    if (!w.load) return marker(spec.kind);
    // Typed into the file by hand: not taken.
    w.missing({ field: path, kind: spec.kind, name: null, reason: 'left_out' });
    return spec.empty;
  }
  if (value === undefined) return undefined;
  // A choice this version of the app does not know.
  const unknown = () => {
    if (!hasContent(value)) return undefined;
    if (!w.load) return marker('value');
    w.missing({ field: path, kind: 'value', name: null, reason: 'left_out' });
    return undefined;
  };
  switch (spec.k) {
    case 'num': return value === null || Number.isFinite(value) ? value : unknown();
    case 'bool': return typeof value === 'boolean' ? value : unknown();
    case 'numText': if (Number.isFinite(value)) return value; break;
    case 'one': return typeof value === 'string' && spec.of.includes(value) ? value : unknown();
    case 'step': return typeof value === 'string' ? w.step(value) : undefined;
    case 'token': return typeof value === 'string' ? w.token(value) : undefined;
    case 'apiName': {
      const name = typeof value === 'string' ? cleanApiName(value) : '';
      return name || !hasContent(value) ? name : unknown() ?? '';
    }
    // An entry of a list of things or choices is left away without a match, so the list itself is what must be filled in.
    case 'list': {
      if (!Array.isArray(value)) return undefined;
      const out: unknown[] = [];
      for (const [i, item] of value.entries()) {
        // Loading: an entry that is left away takes no number, so the marks of the ones after it are on their own entry.
        const next = walk(spec.of, item, beside, spec.of.k === 'ref' || spec.of.k === 'one' ? path : `${path}.${w.load ? out.length : i}`, w);
        if (next !== undefined) out.push(next);
      }
      return out;
    }
    case 'obj': return isObject(value) ? walkFields(spec.of, value, path, w) : undefined;
    case 'map': {
      if (!isObject(value)) return undefined;
      return Object.fromEntries(Object.keys(value).flatMap((name) => {
        // The names an SMS template may give its variables (sms/templates.ts), in any language.
        const item = /^[\u200c\u200d\p{L}\p{M}\p{N}_ .-]{1,64}$/u.test(name) && !hasId(name) ? walk(spec.of, value[name], beside, `${path}.${name}`, w) : undefined;
        return item === undefined ? [] : [[name, item]];
      }));
    }
  }
  if (typeof value !== 'string') return undefined;
  if (spec.k === 'url' || spec.k === 'apiUrl') {
    const { text, lost } = spec.k === 'url' ? cleanUrl(value) : cleanApiUrl(value);
    if (!lost) return lookUpWorkspaceFields(text, path, w);
    if (!w.load) return marker(lost, text);
    if (!noted) w.missing({ field: path, kind: lost, name: null, reason: 'left_out' });
    return lookUpWorkspaceFields(text, path, w);
  }
  return walkText(value, path, w);
}

function walkFields(fields: Readonly<Record<string, Spec>>, value: Json, path: string, w: Walk): Json {
  const out: Json = {};
  for (const [name, spec] of Object.entries(fields)) {
    const next = walk(spec, own(value, name), value, path ? `${path}.${name}` : name, w);
    if (next !== undefined) out[name] = next;
  }
  return out;
}

const stepFields = (type: string): Readonly<Record<string, Spec>> => ({ ...STEP_FIELDS[type as keyof typeof STEP_FIELDS], ...TIMING_FIELDS });
const triggerFields = (type: string): Readonly<Record<string, Spec>> => TRIGGER_FIELDS[type as FlowTriggerType];
export const isFileTrigger = (type: unknown): type is FlowTriggerType => typeof type === 'string' && Object.hasOwn(TRIGGER_FIELDS, type);
export const isFileStep = (type: unknown): boolean => isImplementedNodeType(type) && Object.hasOwn(STEP_FIELDS, type);

// ------------------------------------------------------------ names of this workspace

const live = Prisma.sql`archived_at IS NULL`;
/** Where each kind lives, the part of the app its list belongs to, and what may still be chosen. A name never crosses a workspace: `account_id` and RLS. */
const SOURCES: Record<RefKind, { area: RouteArea; from: Prisma.Sql; id: Prisma.Sql; name: Prisma.Sql; open?: Prisma.Sql; parent?: Prisma.Sql }> = {
  tag: { area: 'contacts', from: Prisma.sql`tags`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  field: { area: 'contacts', from: Prisma.sql`custom_fields`, id: Prisma.sql`id::text`, name: Prisma.sql`field_name`, parent: Prisma.sql`field_type` },
  segment: { area: 'contacts', from: Prisma.sql`segments`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  // Secret values are never offered in a step.
  workspace_field: { area: 'contacts', from: Prisma.sql`workspace_attributes`, id: Prisma.sql`key`, name: Prisma.sql`key`, open: Prisma.sql`NOT is_secret` },
  sequence: { area: 'automation', from: Prisma.sql`sequences`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: Prisma.sql`status<>'archived'` },
  // A step holds a template's name, the same for every language.
  template: { area: 'templates', from: Prisma.sql`message_templates`, id: Prisma.sql`name`, name: Prisma.sql`name`, open: Prisma.sql`archived_at IS NULL AND delete_requested_at IS NULL` },
  sms_template: { area: 'templates', from: Prisma.sql`sms_templates`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  form: { area: 'automation', from: Prisma.sql`whatsapp_forms`, id: Prisma.sql`id::text`, name: Prisma.sql`name` },
  service: { area: 'appointments', from: Prisma.sql`appointment_services`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  location: { area: 'appointments', from: Prisma.sql`appointment_locations`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  pipeline: { area: 'deals', from: Prisma.sql`pipelines`, id: Prisma.sql`id::text`, name: Prisma.sql`name` },
  stage: { area: 'deals', from: Prisma.sql`pipeline_stages`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, parent: Prisma.sql`pipeline_id::text` },
  product: { area: 'shop', from: Prisma.sql`products`, id: Prisma.sql`retailer_id`, name: Prisma.sql`name`, open: Prisma.sql`NOT is_hidden` },
  conversion: { area: 'own', from: Prisma.sql`conversion_event_types`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: live },
  flow: { area: 'automation', from: Prisma.sql`flows`, id: Prisma.sql`id::text`, name: Prisma.sql`name`, open: Prisma.sql`status<>'archived'` },
  team: { area: 'own', from: Prisma.sql`teams`, id: Prisma.sql`id::text`, name: Prisma.sql`name` },
};

/** Kinds a step holds by name already. */
const NAMED: ReadonlySet<RefKind> = new Set(['template', 'workspace_field']);

interface NameRow { kind: RefKind; id: string; name: string; parent: string | null }
type Wanted = Map<RefKind, Set<string>>;
const want = (wanted: Wanted, kind: RefKind, key: string) => { wanted.set(kind, (wanted.get(kind) ?? new Set()).add(key)); };

/**
 * The rows for these ids (saving) or names (loading), one query for each kind. A part of the app that the member's custom role
 * cannot see gives nothing, so a file is no way to ask what is there.
 */
async function readNames(tx: TenantTransaction, caller: AccountContext, wanted: Wanted, by: 'id' | 'name'): Promise<NameRow[]> {
  const rows: NameRow[] = [];
  for (const [kind, keys] of wanted) {
    const source = SOURCES[kind];
    if (!areaRole(caller, source.area)) continue;
    const found = await tx.$queryRaw<Omit<NameRow, 'kind'>[]>`SELECT DISTINCT ${source.id} AS id, ${source.name} AS name, ${source.parent ?? Prisma.sql`NULL::text`} AS parent
      FROM ${source.from} WHERE account_id=${caller.accountId}::uuid AND ${by === 'id' ? source.id : source.name}=ANY(${[...keys]}::text[])
      ${by === 'name' && source.open ? Prisma.sql`AND ${source.open}` : Prisma.empty}`;
    for (const row of found) rows.push({ ...row, kind });
  }
  return rows;
}

// ------------------------------------------------------------ saving

export interface FlowFile { format: string; version: number; flows: Json[] }

/** A flow as the file needs it. */
export interface FileFlowSource {
  id?: string; name: string; description: string | null; channel_scope: string; trigger_type: string; trigger_config: unknown; extra_triggers: unknown; entry_node_id: string | null;
  fallback_policy: unknown; canvas_notes: unknown; whatsapp_config_id: string | null;
  nodes: ReadonlyArray<{ node_key: string; node_type: string; config: unknown; position_x: number; position_y: number }>;
}

const STEP_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const goodKey = (key: unknown): key is string => typeof key === 'string' && STEP_KEY.test(key) && !hasId(key) && !RESERVED.has(key);

/** The file for these flows. Pure: `nameOf` answers for a kind and id. */
export function buildFlowFile(flows: readonly FileFlowSource[], nameOf: Walk['nameOf']): FlowFile {
  const tokens = new Map<string, string>();
  const token = (value: string) => {
    const text = plain(value);
    if (!hasId(text)) return text;
    if (!tokens.has(value)) tokens.set(value, `id_${tokens.size + 1}`);
    return tokens.get(value)!;
  };
  const inFile = (id: string) => flows.some((flow) => flow.id !== undefined && flow.id === id.toLowerCase());
  return {
    format: FLOW_FILE_FORMAT, version: FLOW_FILE_VERSION,
    flows: flows.map((flow) => {
      // A key made elsewhere may be an id: such steps get a new one.
      const taken = new Set(flow.nodes.map((n) => n.node_key).filter(goodKey)), keys = new Map<string, string>();
      let n = 0;
      for (const { node_key: key } of flow.nodes) {
        let next = key;
        if (!goodKey(key)) { do next = `step_${++n}`; while (taken.has(next)); taken.add(next); }
        keys.set(key, next);
      }
      const w: Walk = { load: false, nameOf, inFile, find: () => ({ reason: 'no_match' }), step: (key) => keys.get(key) ?? '', token, missing: () => {} };
      const fields = (list: Readonly<Record<string, Spec>>, config: unknown) => {
        const open = openToFill(config);
        return walkFields(list, isObject(config) ? config : {}, '', open.length ? { ...w, open: new Set(open) } : w);
      };
      // As duplicating does: a flow of both channels from before becomes a WhatsApp one.
      const channel = flow.channel_scope === 'instagram' || isOwnScope(flow.channel_scope) ? flow.channel_scope : 'whatsapp';
      const triggers = effectiveTriggers(flow.channel_scope === 'any' ? triggersForChannel(flow, 'whatsapp') : flow);
      return {
        name: scrub(flow.name).text, description: scrub(flow.description ?? '').text || null, channel,
        triggers: triggers.map((t) => ({ type: t.trigger_type, settings: fields(triggerFields(t.trigger_type), t.config) })),
        entry: flow.entry_node_id === null ? null : keys.get(flow.entry_node_id) ?? null,
        steps: flow.nodes.filter((node) => isFileStep(node.node_type)).map((node) => ({ key: keys.get(node.node_key)!, type: node.node_type, x: node.position_x, y: node.position_y,
          settings: fields(stepFields(node.node_type), node.config) })),
        settings: fields(SETTINGS_FIELDS, flow.fallback_policy),
        notes: (Array.isArray(flow.canvas_notes) ? flow.canvas_notes : []).filter(isObject).map((note) => walkFields(NOTE_FIELDS, note, '', w)),
        ...(flow.whatsapp_config_id || openToFill(flow.fallback_policy).includes('number') ? { number: marker('number') } : {}),
      };
    }),
  };
}

/** The text of the file. The cleaning takes every id out; if one was left all the same, the flow it is in is named and nothing is saved. */
export function flowFileText(file: FlowFile, names: readonly string[]): string {
  const at = file.flows.findIndex((flow) => hasId(JSON.stringify(flow)));
  if (at >= 0) throw new FlowFileError('cannot_be_saved', { flow: names[at] });
  checkJson(file);
  return JSON.stringify(file);
}

const FLOW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The file text of the asked flows' drafts, in the asked order, with an audit entry in the same transaction. One id that is not this
 * workspace's refuses all. A file this app could not load again is refused too.
 */
export async function exportFlows(caller: AccountContext, body: unknown): Promise<string> {
  const ids = isObject(body) ? own(body, 'flow_ids') : undefined;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === 'string' && FLOW_ID.test(id))) throw new FlowFileError('invalid_request');
  const asked = [...new Set((ids as string[]).map((id) => id.toLowerCase()))];
  if (asked.length > FLOW_FILE_LIMITS.flows) throw new FlowFileError('too_many_flows', { max: FLOW_FILE_LIMITS.flows });
  return withTenant(tenantOf(caller), async (tx) => {
    const where = { account_id: caller.accountId };
    // A save of the draft waits for the file or the file for it: never half of each.
    await tx.$queryRaw`SELECT id FROM flows WHERE account_id=${caller.accountId}::uuid AND id=ANY(${asked}::uuid[]) ORDER BY id FOR SHARE`;
    const rows = await tx.flows.findMany({ where: { ...where, id: { in: asked } } });
    if (rows.length !== asked.length) throw new FlowFileError('flow_not_found');
    const nodes = await tx.flow_nodes.findMany({ where: { ...where, flow_id: { in: asked } }, orderBy: [{ created_at: 'asc' }, { node_key: 'asc' }] });
    const flows = asked.map((id) => ({ ...rows.find((row) => row.id === id)!, nodes: nodes.filter((node) => node.flow_id === id) }));
    const big = flows.find((flow) => flow.nodes.length > FLOW_FILE_LIMITS.steps);
    if (big) throw new FlowFileError('too_many_steps', { flow: big.name, max: FLOW_FILE_LIMITS.steps });
    // The first walk only collects the ids, the second one writes the names.
    const wanted: Wanted = new Map();
    buildFlowFile(flows, (kind, id) => { if (!NAMED.has(kind)) { want(wanted, kind, id.toLowerCase()); want(wanted, kind, id); } return undefined; });
    const names = new Map((await readNames(tx, caller, wanted, 'id')).map((row) => [`${row.kind}:${row.id}`, row.name]));
    const text = flowFileText(buildFlowFile(flows, (kind, id) => (NAMED.has(kind) ? id : names.get(`${kind}:${id}`) ?? names.get(`${kind}:${id.toLowerCase()}`))), flows.map((flow) => flow.name));
    if (Buffer.byteLength(text) > FLOW_FILE_LIMITS.bytes) throw new FlowFileError('file_too_large', { max_bytes: FLOW_FILE_LIMITS.bytes });
    await audit(tx, caller, 'flows.exported', asked);
    return text;
  });
}

const audit = (tx: TenantTransaction, caller: AccountContext, action: string, ids: string[]) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
  VALUES(${caller.accountId}::uuid,${caller.userId}::uuid,${action},${ids.length === 1 ? ids[0] : caller.accountId},${JSON.stringify({ flows: ids.length, flow_ids: ids })}::jsonb)`;

// ------------------------------------------------------------ loading

/** Refuses a file that is nested too deep, has too many values or addresses, or has reserved names or characters no text needs. No recursion, so depth cannot hurt. */
export function checkJson(root: unknown): void {
  const open: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  for (let seen = 0, links = 0; open.length; seen++) {
    const next = open.at(-1)!.value;
    if (typeof next === 'string') for (let at = next.indexOf('://'); at >= 0; at = next.indexOf('://', at + 1)) links++;
    if (seen + open.length > FLOW_FILE_LIMITS.values || links > FLOW_FILE_LIMITS.links) throw new FlowFileError('file_too_large', { max_bytes: FLOW_FILE_LIMITS.bytes });
    const { value, depth } = open.pop()!;
    if (typeof value === 'string' ? badCharacters(value) : depth > FLOW_FILE_LIMITS.depth) throw new FlowFileError('invalid_file');
    if (Array.isArray(value)) for (const item of value) open.push({ value: item, depth: depth + 1 });
    else if (isObject(value)) for (const key of Object.keys(value)) {
      if (RESERVED.has(key) || badCharacters(key)) throw new FlowFileError('invalid_file');
      open.push({ value: value[key], depth: depth + 1 });
    }
  }
}

export interface LoadedFlow {
  name: string; description: string | null; channel: 'whatsapp' | 'instagram' | 'webchat' | 'messenger';
  triggers: { trigger_type: FlowTriggerType; config: Json }[]; entry: string | null;
  nodes: { node_key: string; node_type: string; config: Json; position_x: number; position_y: number }[];
  settings: Json; notes: { id: string; text: string; x: number; y: number }[]; missing: MissingItem[];
}

const shareToStoryEnabled = () => instagramEnabled() && process.env.INSTAGRAM_SHARE_TO_STORY_ENABLED?.trim() === 'true';
const clip = (value: unknown, max = 64) => String(value).slice(0, max);
const place = (value: unknown) => (Number.isFinite(value) ? Math.max(-1e6, Math.min(1e6, Math.round(value as number))) : 0);

/** The flows of a checked file, or the reason it is refused. What it must know of the workspace comes from `find`. */
export function readFlowFile(file: unknown, find: Walk['find']): LoadedFlow[] {
  if (!isObject(file) || own(file, 'format') !== FLOW_FILE_FORMAT) throw new FlowFileError('wrong_format');
  if (own(file, 'version') !== FLOW_FILE_VERSION) throw new FlowFileError('unsupported_version', { supported: FLOW_FILE_VERSION });
  const flows = own(file, 'flows');
  if (!Array.isArray(flows) || !flows.length) throw new FlowFileError('invalid_file');
  if (flows.length > FLOW_FILE_LIMITS.flows) throw new FlowFileError('too_many_flows', { max: FLOW_FILE_LIMITS.flows });
  return flows.map((flow: unknown, index) => {
    const bad = () => new FlowFileError('invalid_file', { flow_number: index + 1 });
    if (!isObject(flow) || typeof own(flow, 'name') !== 'string') throw bad();
    const name = cut(scrub(flow.name as string).text.trim(), FLOW_FILE_LIMITS.nameChars).trim();
    const channel = own(flow, 'channel'), triggers = own(flow, 'triggers'), steps = own(flow, 'steps');
    if (!name || (channel !== 'whatsapp' && channel !== 'instagram' && !isOwnScope(channel)) || !Array.isArray(triggers) || !triggers.length
      || triggers.length > FLOW_TRIGGER_LIMITS.extraTriggers + 1 || !triggers.every(isObject) || !Array.isArray(steps) || !steps.every(isObject)) throw bad();
    if (steps.length > FLOW_FILE_LIMITS.steps) throw new FlowFileError('too_many_steps', { flow: name, max: FLOW_FILE_LIMITS.steps });
    const keys = new Set<string>();
    for (const { type, key } of steps) {
      if (!isFileStep(type)) throw new FlowFileError('unknown_step', { flow: name, step_type: clip(type) });
      if (flowStepGatedOff(type) || (type === 'google_sheets' && !googleSheetsEnabled())) throw new FlowFileError('step_not_enabled', { flow: name, step_type: clip(type) });
      if (!goodKey(key) || keys.has(key)) throw bad();
      keys.add(key);
    }
    const missing: MissingItem[] = [];
    /** The config a part of the file becomes, with a mark for each field that could not be brought over. */
    const load = (where: Pick<MissingItem, 'trigger' | 'step' | 'step_type'>, run: (w: Walk) => Json): Json => {
      const marks: Record<string, true> = {}, w = at(where);
      return withToFill(run({ ...w, missing: (item) => { marks[item.field] = true; w.missing(item); } }), marks);
    };
    const at = (where: Pick<MissingItem, 'trigger' | 'step' | 'step_type'>): Walk => ({
      load: true, nameOf: () => undefined, find, step: (key) => (keys.has(key) ? key : ''),
      token: (value) => (hasId(value) ? '' : value), missing: (item) => { if (missing.length < FLOW_FILE_LIMITS.missing) missing.push({ ...where, ...item }); },
    });
    const none = { trigger: null, step: null, step_type: null };
    const settingsOf = (part: Json) => { const s = own(part, 'settings'); return isObject(s) ? s : {}; };
    const loadedTriggers = triggers.map((trigger: Json) => {
      const type = own(trigger, 'type');
      if (!isFileTrigger(type)) throw new FlowFileError('unknown_trigger', { flow: name, trigger: clip(type) });
      if (flowTriggerGatedOff(type) || (type === 'ig_shared_post' && !instagramSharedPostTriggerEnabled()) || (type === 'ig_share_to_story' && !shareToStoryEnabled()))
        throw new FlowFileError('trigger_not_enabled', { flow: name, trigger: type });
      return { trigger_type: type, config: load({ ...none, trigger: type }, (w) => walkFields(triggerFields(type), settingsOf(trigger), '', w)) };
    });
    if (JSON.stringify(loadedTriggers.slice(1)).length > FLOW_TRIGGER_LIMITS.extraTriggersChars) throw bad();
    const nodes = steps.map((step: Json) => {
      const type = step.type as string, node_key = step.key as string;
      const settings = settingsOf(step);
      if (hasContent(own(settings, 'fallback_rule')) && type === 'send_template' && !sendFallbackEnabled())
        throw new FlowFileError('setting_not_enabled', { flow: name, step: node_key, setting: 'fallback_rule' });
      return { node_key, node_type: type, config: load({ ...none, step: node_key, step_type: type }, (w) => walkFields(stepFields(type), settings, '', w)), position_x: place(own(step, 'x')), position_y: place(own(step, 'y')) };
    });
    const settings = load(none, (w) => {
      walk({ k: 'omit', kind: 'number' }, own(flow, 'number'), flow, 'number', w);
      const { entry_limit, ...rest } = walkFields(SETTINGS_FIELDS, settingsOf(flow), '', w);
      if (entry_limit === undefined || validEntryLimit(entry_limit)) return entry_limit === undefined ? rest : { ...rest, entry_limit };
      w.missing({ field: 'entry_limit', kind: 'value', name: null, reason: 'left_out' });
      return rest;
    });
    const notes = own(flow, 'notes');
    const entry = own(flow, 'entry');
    const description = own(flow, 'description');
    return {
      name, description: typeof description === 'string' ? cut(scrub(description).text, FLOW_FILE_LIMITS.descriptionChars).trim() || null : null, channel,
      triggers: loadedTriggers, entry: typeof entry === 'string' && keys.has(entry) ? entry : null, nodes, settings, missing,
      notes: (Array.isArray(notes) ? notes : []).filter(isObject).slice(0, CANVAS_NOTE_LIMITS.notes).flatMap((note, i) => {
        const { text } = walkFields(NOTE_FIELDS, note, `notes.${i}`, at(none));
        return typeof text === 'string' ? [{ id: `n${i + 1}`, text: cut(text, CANVAS_NOTE_LIMITS.chars), x: place(own(note, 'x')), y: place(own(note, 'y')) }] : [];
      }),
    };
  });
}

/** `name`, or `name (2)`, `name (3)` ... when it is taken. */
function freeName(name: string, taken: Set<string>): string {
  let next = name;
  for (let n = 2; taken.has(next); n++) next = `${cut(name, FLOW_FILE_LIMITS.nameChars - 8)} (${n})`;
  taken.add(next);
  return next;
}

export interface ImportedFlow { id: string; name: string; channel: string; missing: MissingItem[] }

/**
 * Loads a file: every flow a new draft, all in one transaction or none. Two loads of a workspace wait for each other, so the same
 * file within 60 seconds is refused, also by a double click: a flow's id begins with a print of the workspace and the file.
 */
export async function importFlows(caller: AccountContext, file: unknown): Promise<ImportedFlow[]> {
  const { accountId, userId } = caller;
  checkJson(file);
  // The first walk checks the file and collects the names.
  const wanted: Wanted = new Map();
  const checked = readFlowFile(file, (kind, name) => { want(wanted, kind, name); return { reason: 'no_match' }; });
  if (!hasMinRole(caller.role, 'admin')) {
    const secrets = await secretAttributeKeys(accountId);
    for (const [i, flow] of ((file as FlowFile).flows).entries()) for (const step of flow.steps as Json[])
      if (step.type === 'api_request' && secrets.size && apiNodeUsesSecrets(isObject(step.settings) ? step.settings : {}, secrets)) throw new FlowFileError('secret_needs_admin', { flow: checked[i].name });
  }
  // Backlog 341, as in PUT /api/flows/[id]: only admins (with a custom role: of the shop) create coupons.
  const shopRole = areaRole(caller, 'shop');
  const codes = shopRole && hasMinRole(shopRole, 'admin') ? undefined : checked.find((flow) => flow.nodes.some((node) => makesDiscountCodes(node.config)));
  if (codes) throw new FlowFileError('discount_code_needs_admin', { flow: codes.name });
  const print = createHash('sha256').update(`flow-file:${accountId}:${canonicalJson(file)}`).digest('hex');
  const prefix = `${print.slice(0, 8)}-${print.slice(8, 12)}-`;
  return withTenant(tenantOf(caller), async (tx) => {
    for (const channel of ['webchat', 'messenger'] as const)
      if (checked.some((flow) => flow.channel === channel) && await ownScopeRefusal(tx, accountId, channel)) throw new FlowFileError('channel_not_available', { channel });
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`flow-file:${accountId}`}, 0))`;
    const [same] = await tx.$queryRaw<{ wait: number }[]>`SELECT greatest(1, ceil(extract(epoch FROM max(created_at)+${FLOW_FILE_LIMITS.sameFileSeconds}*interval '1 second'-clock_timestamp())))::int AS wait
      FROM flows WHERE account_id=${accountId}::uuid AND id::text LIKE ${`${prefix}%`} AND created_at>clock_timestamp()-${FLOW_FILE_LIMITS.sameFileSeconds}*interval '1 second' HAVING count(*)>0`;
    if (same) throw new FlowFileError('already_loaded', { retry_after_seconds: same.wait });

    const ids = checked.map(() => `${prefix}${randomUUID().slice(14)}`);
    const rows = new Map<string, NameRow[]>();
    for (const row of await readNames(tx, caller, wanted, 'name')) rows.set(`${row.kind}:${row.name}`, [...(rows.get(`${row.kind}:${row.name}`) ?? []), row]);
    const find: Walk['find'] = (kind, name, parent, outside) => {
      // Flows that start each other stay together; one that was not in the file is not taken for another with its name.
      const inFile = kind === 'flow' && !outside ? checked.flatMap((flow, i) => ((file as FlowFile).flows[i].name === name && flow.name ? [ids[i]] : [])) : [];
      const found = inFile.length ? inFile : (rows.get(`${kind}:${name}`) ?? []).filter((row) => (parent === undefined || row.parent === parent)).map((row) => row.id);
      return found.length === 1 ? { id: found[0] } : { reason: found.length ? 'several_matches' : 'no_match' };
    };
    const flows = readFlowFile(file, find);
    const smsTemplates = await smsTemplatesFor(tx, accountId, flows.flatMap((flow) => flow.nodes));
    for (const { config } of flows.flatMap((flow) => flow.nodes).filter((node) => node.node_type === 'send_sms' && node.config.sms_template_id)) {
      const own = smsTemplates?.get(config.sms_template_id as string);
      if (own) config.template = { name: own.name, body: own.body, category: own.category, variables: own.variables, url_host: own.url_host };
    }
    const taken = new Set((await tx.flows.findMany({ where: { account_id: accountId }, select: { name: true } })).map((row) => row.name));
    const named = flows.map((flow, i) => ({ ...flow, id: ids[i], name: freeName(flow.name, taken) }));
    const json = (value: unknown) => value as Prisma.InputJsonValue;
    await tx.flows.createMany({ data: named.map(({ triggers: [first, ...extra], ...flow }) => ({
      id: flow.id, user_id: userId, account_id: accountId, name: flow.name, description: flow.description, status: 'draft', trigger_type: first.trigger_type,
      trigger_config: json(first.config), extra_triggers: json(extra), entry_node_id: flow.entry, fallback_policy: json(flow.settings), channel_scope: flow.channel,
      canvas_notes: json(flow.notes), test_numbers: [], test_usernames: [],
      // Else choosing the number, which moves updated_at, would look like somebody else's save to the open editor.
      draft_saved_at: new Date(),
    })) });
    // One statement for up to 10,000 steps; created_at keeps their order, as saveDraft does.
    await tx.$executeRaw`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y,created_at)
      SELECT ${accountId}::uuid,flow_id,node_key,node_type,config,position_x,position_y,now()+ord*interval '1 microsecond' FROM ROWS FROM (jsonb_to_recordset(${JSON.stringify(named.flatMap((flow) => flow.nodes.map((node) => ({ flow_id: flow.id, ...node }))))}::jsonb)
        AS (flow_id uuid,node_key text,node_type text,config jsonb,position_x int,position_y int)) WITH ORDINALITY AS n(flow_id,node_key,node_type,config,position_x,position_y,ord)`;
    await audit(tx, caller, 'flows.imported', ids);
    return named.map(({ id, name, channel, missing }) => ({ id, name, channel, missing }));
  });
}

