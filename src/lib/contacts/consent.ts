// ============================================================
// Contact consent.
//
// Opted out (`opted_out_at`): no marketing — no broadcasts, scheduled
// automations or template steps. Replies to a customer who writes in are
// still allowed. Blocked (`blocked_at`): no automated messages at all —
// no flows, automations, AI replies or broadcasts. Agents can still
// write manually from the inbox.
//
// v1.1-i: a workspace can make an opt-out stop more (consent_settings.opt_out_blocks, applied by
// ./send-suppression while CONSENT_STATUS_V2_ENABLED is on):
//   marketing              the rule above (the default)
//   marketing_and_utility  also every automated template (order notices, reminders)
//   all_automated          also every automated message: flows, rules, AI replies, the away message
// ============================================================

import type { DataClient } from '@/lib/data/types';

// Built-in English keywords on every channel. Instagram workspaces can add their
// own words in any language (instagram_consent_settings, Stage 5), and so can WhatsApp ones
// (consent_settings, v1.1-h) while WHATSAPP_CONSENT_SETTINGS_ENABLED is on.
// Client components import this file: keep it free of server imports.
// 'STOP PROMOTIONS' is the label of Meta's marketing opt-out quick-reply button; the Hindi one is that button in our Hindi
// template library (template-library-hi.json). Meta returns the label as the payload, so a new wording must be added here.
const OPT_OUT = new Set(['STOP', 'STOP ALL', 'STOP PROMOTIONS', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT', 'प्रमोशन बंद करें']);
const OPT_IN = new Set(['START', 'SUBSCRIBE', 'UNSTOP', 'OPT IN', 'OPTIN']);

/** The built-in keywords, for display next to a workspace's own. */
export const BUILT_IN_OPT_OUT = [...OPT_OUT];
export const BUILT_IN_OPT_IN = [...OPT_IN];

export type ConsentKeyword = 'opt_out' | 'opt_in';

/** A workspace's own keywords (stored trimmed and lowercased, 1-50 characters, up to 20 each). */
export interface CustomConsentKeywords {
  optOut: readonly string[];
  optIn: readonly string[];
}

/** How a workspace keyword is stored and compared: trimmed, inner spaces collapsed, case folded. */
export function normalizeConsentKeyword(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * A whole message that is exactly a consent keyword: a built-in one (case,
 * punctuation, '_' and '-' ignored), or one of the workspace's own (exact match
 * after trimming and case folding). An opt-out word wins over an opt-in word.
 */
export function consentKeyword(text: string, custom?: CustomConsentKeywords | null): ConsentKeyword | null {
  const word = text.trim().replace(/[.!\s]+$/, '').replace(/[\s_-]+/g, ' ').trim().toUpperCase();
  if (OPT_OUT.has(word)) return 'opt_out';
  if (custom) {
    const own = normalizeConsentKeyword(text);
    if (own && custom.optOut.includes(own)) return 'opt_out';
    if (OPT_IN.has(word)) return 'opt_in';
    if (own && custom.optIn.includes(own)) return 'opt_in';
    return null;
  }
  if (OPT_IN.has(word)) return 'opt_in';
  return null;
}

/**
 * The consent keyword of a template quick-reply tap: its label or its payload.
 * Only an opt-out counts; a 'Start' button usually starts a flow, so a tap never
 * opts in (typing START still does).
 */
export function quickReplyOptOut(label: string | null, payload: string | null): ConsentKeyword | null {
  return [label, payload].some((value) => value && consentKeyword(value) === 'opt_out') ? 'opt_out' : null;
}

export interface ConsentState {
  opted_out_at?: string | null;
  blocked_at?: string | null;
}

/** What a workspace's opt-out stops, weakest first. */
export const OPT_OUT_BLOCKS = ['marketing', 'marketing_and_utility', 'all_automated'] as const;
export type OptOutBlocks = (typeof OPT_OUT_BLOCKS)[number];

/** `utility`: an automated template. `automated`: any other automated message. */
export type SendKind = 'marketing' | 'utility' | 'automated' | 'authentication';

/**
 * Why a contact must not get this send, or null when it may. A marketing send (the default) is refused after an
 * opt-out whatever the workspace chose; a stronger choice only ever refuses more. A one-time code is never refused.
 */
export function sendSuppression(contact: ConsentState | null | undefined, kind: SendKind = 'marketing',
  blocks: OptOutBlocks = 'marketing'): string | null {
  if (kind === 'authentication') return null;
  if (contact?.blocked_at) return 'Contact is blocked';
  if (!contact?.opted_out_at) return null;
  const stopped = kind === 'marketing' || blocks === 'all_automated' || (kind === 'utility' && blocks === 'marketing_and_utility');
  return stopped ? 'Contact opted out' : null;
}

/**
 * Records a keyword opt-out or clears it on opt-in. Idempotent. A STOP from someone a member had already opted out keeps the
 * time but becomes the customer's own, so an opt-in for many contacts (S7a) never clears it.
 */
export async function applyConsentKeyword(
  db: DataClient,
  accountId: string,
  contactId: string,
  keyword: ConsentKeyword
): Promise<void> {
  if (keyword === 'opt_out') {
    // Before the opt-out itself: when a bulk opt-in holds the row, this waits for it, and the opt-out below then applies.
    const { error } = await db.from('contacts').update({ opt_out_source: 'keyword' })
      .eq('id', contactId).eq('account_id', accountId).eq('opt_out_source', 'agent');
    if (error) throw new Error('Contact consent update failed');
  }
  const query = db
    .from('contacts')
    .update(
      keyword === 'opt_out'
        ? { opted_out_at: new Date().toISOString(), opt_out_source: 'keyword' }
        : { opted_out_at: null, opt_out_source: null, opted_in_at: new Date().toISOString(), opt_in_source: 'keyword' }
    )
    .eq('id', contactId)
    .eq('account_id', accountId);
  const { error } = await (keyword === 'opt_out' ? query.is('opted_out_at', null) : query);
  if (error) throw new Error('Contact consent update failed');
}

