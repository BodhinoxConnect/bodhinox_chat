// Customer details in saved replies: `{{first_name|there}}` style tokens
// filled into the composer draft when the agent inserts a saved reply. Pure
// and client-safe. The agent always sees the filled text before sending.
//
// One pass over the saved text only: a value that itself looks like a token
// (a customer named "{{phone}}") is inserted literally and never expanded.
// The result is plain text for a textarea; nothing here produces HTML.
import { MASK_CHAR } from './masking';

export const QUICK_REPLY_VARIABLES = [
  'first_name',
  'name',
  'phone',
  'email',
  'company',
  'city',
  'agent_name',
  'business_name',
] as const;
export type QuickReplyVariable = (typeof QUICK_REPLY_VARIABLES)[number];

export interface QuickReplyVariableContext {
  contact?: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    company?: string | null;
    city?: string | null;
  } | null;
  agentName?: string | null;
  businessName?: string | null;
  /** Workspace custom fields and this contact's values by field id. Omit both when not loaded: custom tokens then stay as written. */
  customFields?: readonly { id: string; field_name: string }[];
  customValues?: Readonly<Record<string, string | null | undefined>>;
}

const TOKEN = /\{\{\s*([^{}|]{1,80}?)\s*(?:\|([^{}|]{0,100}))?\}\}/g;
const CUSTOM = /\{\{\s*custom\./i;

/** Flow-style `contact.*` names map to the bare ones. */
const ALIASES: Record<string, QuickReplyVariable> = {
  'contact.name': 'name',
  'contact.email': 'email',
  'contact.phone': 'phone',
  'contact.company': 'company',
  'contact.city': 'city',
};

export function usesCustomVariables(text: string): boolean {
  return CUSTOM.test(text);
}

const clean = (value: string | null | undefined) => (value ?? '').trim();

function displayName(raw: string | null | undefined): string {
  const name = clean(raw).replace(/\s+/g, ' ');
  // A "name" with no letter (a number, an emoji) is not a name.
  return /\p{L}/u.test(name) ? name : '';
}

function builtIn(key: QuickReplyVariable, ctx: QuickReplyVariableContext): string {
  const contact = ctx.contact ?? {};
  switch (key) {
    case 'name':
      return displayName(contact.name);
    case 'first_name':
      return displayName(contact.name).split(' ')[0] ?? '';
    case 'phone': {
      // A masked member only holds a dotted number: treat it as unknown.
      const phone = clean(contact.phone);
      return phone.includes(MASK_CHAR) ? '' : phone;
    }
    case 'email':
      return clean(contact.email);
    case 'company':
      return clean(contact.company);
    case 'city':
      return clean(contact.city);
    case 'agent_name':
      return clean(ctx.agentName);
    case 'business_name':
      return clean(ctx.businessName);
  }
}

export function fillQuickReplyVariables(
  text: string,
  ctx: QuickReplyVariableContext
): string {
  return text.replace(TOKEN, (token, rawKey: string, rawFallback?: string) => {
    const key = rawKey.trim().toLowerCase();
    const fallback = rawFallback?.trim() ?? '';
    let value: string;
    if (key.startsWith('custom.')) {
      if (!ctx.customFields) return token;
      const wanted = key.slice('custom.'.length).trim();
      const field = ctx.customFields.find(
        (f) =>
          f.id.toLowerCase() === wanted ||
          f.field_name.trim().toLowerCase() === wanted
      );
      if (!field) return token;
      value = String(ctx.customValues?.[field.id] ?? '').trim();
    } else {
      const name =
        ALIASES[key] ??
        (QUICK_REPLY_VARIABLES as readonly string[]).find((v) => v === key);
      if (!name) return token;
      value = builtIn(name as QuickReplyVariable, ctx);
    }
    return value || fallback;
  });
}
