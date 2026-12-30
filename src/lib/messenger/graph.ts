// Meta calls for connecting a Facebook Page to Messenger and sending from it (v2.3-f). Login and code exchange are Facebook Login for Business
// as Instagram's Unified Login uses it (src/lib/instagram/graph.ts); requests, paging and error cleaning are those of
// src/lib/meta-ads/graph.ts: a token travels in the Authorization header (debug_token takes the inspected one as the query
// parameter Meta defines) and an error keeps Meta's codes only. The Page's webhook fields: src/lib/meta/page-subscription.ts.
import { buildUnifiedLoginUrl, exchangeFacebookLongLived, exchangeUnifiedCode } from '@/lib/instagram/graph';
import type { IgGenericCard, IgTemplateButton, QuickReply } from '@/lib/instagram/graph-limits';
import { leaseFetch } from '@/lib/jobs/lease';
import { failure, getAll, GRAPH_BASE, request } from '@/lib/meta-ads/graph';
import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import type { MessengerConfig } from './config';
import { cleanText } from './parse';

/** What a Page needs before it can be connected: Meta permissions, and the person's (or system user's) tasks on the Page. */
export const MESSENGER_PERMISSIONS = ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'] as const;
export const PAGE_TASKS = ['MESSAGING', 'MODERATE'] as const;

const PAGE_ID = /^\d{1,32}$/;

/** The Facebook Login for Business dialog. A code is asked for whatever token type the configuration has. */
export function buildMessengerLoginUrl(config: MessengerConfig, state: string): string {
  const url = new URL(buildUnifiedLoginUrl(config, { state, configId: config.configId }));
  url.searchParams.delete('prompt'); // Instagram's: it asks for the password again.
  url.searchParams.set('override_default_response_type', 'true');
  return url.toString();
}

export interface TokenFacts {
  /** Meta accepts the token and it is of our app. */
  valid: boolean;
  /** Meta's code[:subcode] for a token it does not accept. */
  errorCode: string | null;
  /** USER, SYSTEM_USER or PAGE. */
  type: string | null;
  /** The Page of a Page token. */
  pageId: string | null;
  permissions: string[];
}

/** What Meta says about a login or Page token. It is asked with the app's own token, so a thrown error is never about `token`. */
export async function inspectToken(config: Pick<MessengerConfig, 'appId' | 'appSecret'>, token: string): Promise<TokenFacts> {
  const { data } = await request<{ data?: Record<string, unknown> }>('GET', 'debug_token', `${config.appId}|${config.appSecret}`,
    { params: { input_token: token } });
  if (!data || typeof data.is_valid !== 'boolean') throw new MetaApiError('Meta API error: debug_token', { httpStatus: 502 });
  const { code, subcode } = (data.error ?? {}) as { code?: unknown; subcode?: unknown };
  return {
    valid: data.is_valid && String(data.app_id) === config.appId,
    errorCode: Number.isSafeInteger(code) ? `${code}${Number.isSafeInteger(subcode) && subcode ? `:${subcode}` : ''}` : null,
    type: typeof data.type === 'string' ? data.type : null,
    pageId: data.profile_id != null && PAGE_ID.test(String(data.profile_id)) ? String(data.profile_id) : null,
    permissions: (Array.isArray(data.scopes) ? data.scopes : [])
      .filter((s): s is string => typeof s === 'string' && /^[a-z_]{1,64}$/.test(s)).slice(0, 100),
  };
}

/**
 * Login code -> a token whose Page tokens last, and its permissions. A system user's token does not expire; a person's is
 * made long-lived first, because a Page token read with a short-lived one ends within hours.
 */
export async function exchangeMessengerCode(config: MessengerConfig, code: string): Promise<{ token: string; permissions: string[] }> {
  const { accessToken } = await exchangeUnifiedCode(config, code);
  const facts = await inspectToken(config, accessToken);
  if (!facts.valid) throw new MetaApiError('Meta API error: token invalid', { code: 190, httpStatus: 400 });
  return {
    token: facts.type === 'USER' ? (await exchangeFacebookLongLived(config, accessToken)).accessToken : accessToken,
    permissions: facts.permissions,
  };
}

/** A Page shared in the login. `pageToken` is a secret; null when Meta gave none. */
export interface SharedPage { pageId: string; name: string | null; pageToken: string | null; missingTasks: string[] }

/** The Pages the login shared, with their tokens and what the person still lacks on each. */
export async function listSharedPages(token: string): Promise<SharedPage[]> {
  const rows = await getAll<{ id?: unknown; name?: unknown; access_token?: unknown; tasks?: unknown }>(
    'me/accounts', token, { fields: 'id,name,access_token,tasks', limit: 100 });
  return rows.flatMap((row) => {
    if (typeof row.id !== 'string' || !PAGE_ID.test(row.id)) return [];
    // A Page on the new Pages experience names its tasks PROFILE_PLUS_MESSAGING and so on.
    const tasks = (Array.isArray(row.tasks) ? row.tasks : []).map((task) => String(task).replace(/^PROFILE_PLUS_/, ''));
    return [{
      pageId: row.id,
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 500) || null : null,
      pageToken: typeof row.access_token === 'string' && row.access_token ? row.access_token : null,
      missingTasks: PAGE_TASKS.filter((task) => !tasks.includes(task)),
    }];
  });
}

/** The name on a person's Messenger profile; null when Meta gives none (it answers {} without the approval for names). */
export async function getPersonName(psid: string, pageToken: string): Promise<string | null> {
  const { name, first_name, last_name } = await request<Record<string, unknown>>('GET', psid, pageToken, { params: { fields: 'name,first_name,last_name' } });
  const words = typeof name === 'string' && name.trim() ? [name] : [first_name, last_name].filter((part) => typeof part === 'string');
  return cleanText(words.join(' ').slice(0, 500)).trim() || null;
}

/**
 * One message: a text (v2.3-g: with quick replies, or with 1 to 3 buttons as a button template), a row of cards, or one file that Meta
 * fetches from an https address. What fits is checked in sender.ts.
 */
export type MessengerContent =
  | { text: string; quickReplies?: QuickReply[]; buttons?: IgTemplateButton[] }
  | { cards: IgGenericCard[] }
  | { type: 'image' | 'video' | 'audio' | 'file'; url: string };

const templateButton = (button: IgTemplateButton) => (button.type === 'web_url'
  ? { type: 'web_url', title: button.title.trim(), url: button.url }
  : { type: 'postback', title: button.title.trim(), payload: button.payload });

function messageOf(content: MessengerContent): Record<string, unknown> {
  if ('text' in content) {
    if (content.buttons) return { attachment: { type: 'template', payload: { template_type: 'button', text: content.text, buttons: content.buttons.map(templateButton) } } };
    return { text: content.text, ...(content.quickReplies
      ? { quick_replies: content.quickReplies.map(({ title, payload }) => ({ content_type: 'text', title: title.trim(), payload })) } : {}) };
  }
  if ('cards' in content) return { attachment: { type: 'template', payload: { template_type: 'generic', elements: content.cards.map((card) => ({
    title: card.title.trim(), ...(card.subtitle ? { subtitle: card.subtitle.trim() } : {}), ...(card.imageUrl ? { image_url: card.imageUrl } : {}),
    ...(card.defaultUrl ? { default_action: { type: 'web_url', url: card.defaultUrl } } : {}),
    ...(card.buttons?.length ? { buttons: card.buttons.map(templateButton) } : {}),
  })) } } };
  return { attachment: { type: content.type, payload: { url: content.url } } };
}

/**
 * The Send API. `humanAgentTag`: outside the 24 hours (window.ts decides). Meta fetches a file before it answers, so a file has longer.
 * Not `request`, which refuses every write on staging: a message goes to the people staging allows (msgr:<id>). A lost answer, and
 * one without a message id, is never a 4xx, so dispatchOnce records the send as unknown.
 */
export async function sendMessage(pageId: string, pageToken: string, psid: string, content: MessengerContent,
  options: { humanAgentTag: boolean; replyToMid?: string }): Promise<{ messageId: string }> {
  assertStagingRecipient('messenger', psid);
  const response = await leaseFetch(`${GRAPH_BASE}/${pageId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pageToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient: { id: psid },
      ...(options.humanAgentTag ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : { messaging_type: 'RESPONSE' }),
      ...(options.replyToMid ? { reply_to: { mid: options.replyToMid } } : {}),
      message: messageOf(content),
    }),
    signal: AbortSignal.timeout('text' in content ? 15_000 : 60_000),
  });
  if (!response.ok) await failure(response);
  const { message_id } = (await response.json()) as { message_id?: unknown };
  if (typeof message_id !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(message_id)) throw new MetaApiError('Meta API error: send', { httpStatus: 502 });
  return { messageId: message_id };
}
