// Browser calls for the campaign actions added with the Campaigns redesign:
// Instagram broadcasts (estimate, create) and pause / resume / send now.
// Every route checks the session, role and campaigns.send on the server.
import { authFetch } from '@/lib/auth/client';
import type { PaymentGroup } from '@/lib/audience/outcomes';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import { audienceLimitsOf } from '@/lib/broadcasts/audience-limits-flag';
import type { AbHoldoutChoice, LinkTags } from '@/lib/broadcast-create';
import type { OrderListItem } from '@/lib/commerce/orders';
import type { SavedFallback } from '@/lib/fallback/flag';
import type { CampaignFallbackView } from './campaign-fallback';
import type { CampaignCostStatus, WorkspaceCost } from './cost-cap-flag';
import type { NumberDailyLimit } from './daily-limit-flag';
import type { SendTime, SendTimePreview } from './local-time-flag';
import type { CampaignNumbersView, NumberShare } from './number-choice';
import type { NumberChoice } from './several-numbers-flag';
import type { MissingValueMode } from './personalise-flag';
import type { ReplyRouting } from './reply-routing-flag';
import type { CampaignProductChoice } from './campaign-products';

/** Backlog 69: what an Instagram campaign sends instead of a text. */
export interface InstagramContentChoice { type: 'template' | 'flow'; id: string }
export interface InstagramContents {
  templates: { id: string; name: string; kind: 'cards' | 'button'; payload: unknown }[];
  flows: { id: string; name: string }[];
}
export const fetchInstagramContents = (): Promise<InstagramContents> => call('/api/broadcasts/instagram', { cache: 'no-store' }, 'Could not load the saved messages');

export interface InstagramAudienceCount {
  onInstagram: number;
  eligible: number;
  /** With a later time: of `eligible`, the ones whose 24 hours end before it. */
  outByThen?: number;
}

/** Only the audience fields the server accepts; wizard-only fields (csvText, csvCountryCode) never travel. */
function audienceBody(audience: AudienceConfig) {
  return {
    type: audience.type,
    tagIds: audience.tagIds,
    customField: audience.customField,
    excludeTagIds: audience.excludeTagIds,
    segmentId: audience.segmentId,
    listId: audience.listId,
    ...(audience.skipRecentDays ? { skipRecentDays: audience.skipRecentDays } : {}),
    // WhatsApp campaigns only: the server refuses them here, so a choice is never dropped unseen.
    ...audienceLimitsOf(audience),
  };
}

async function call<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const response = await authFetch(url, { headers: { 'Content-Type': 'application/json' }, ...init });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const body = payload as { error?: string; code?: unknown; field?: unknown };
    // The reason code (when the route gives one) lets the page show a translated message.
    throw Object.assign(new Error(body.error || fallback), { code: typeof body.code === 'string' ? body.code : undefined, field: body.field });
  }
  return payload as T;
}

export function estimateInstagramAudience(audience: AudienceConfig, scheduledAt?: string): Promise<InstagramAudienceCount> {
  return call('/api/broadcasts/instagram/estimate', { method: 'POST', body: JSON.stringify({ audience: audienceBody(audience), ...(scheduledAt ? { scheduledAt } : {}) }) },
    'Could not count the audience');
}

/** The last three only with their switch (backlog 69): a server with it off refuses them. `duplicate`: an earlier try with this request id made the campaign. */
export async function createInstagramCampaign(input: { name: string; text: string; audience: AudienceConfig; content?: InstagramContentChoice; scheduledAt?: string; clientRequestId?: string }): Promise<{ id: string; duplicate: boolean }> {
  const result = await call<{ id?: unknown; duplicate?: unknown }>('/api/broadcasts/instagram', {
    method: 'POST',
    body: JSON.stringify({ ...input, audience: audienceBody(input.audience) }),
  }, 'Could not create the campaign');
  if (typeof result.id !== 'string') throw new Error('Campaign creation returned no identifier');
  return { id: result.id, duplicate: result.duplicate === true };
}

export function pauseCampaign(id: string): Promise<unknown> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/pause`, { method: 'POST', body: '{}' }, 'Could not pause the campaign');
}

/** Resume a paused or stalled campaign (pending), or retry its failed recipients. */
export function resumeCampaign(id: string, scope: 'pending' | 'failed'): Promise<{ resuming?: number; remaining?: number; waits_for_quiet_hours?: boolean; number_not_working?: number }> {
  return call(`/api/whatsapp/broadcast/${encodeURIComponent(id)}/resume`, { method: 'POST', body: JSON.stringify({ scope }) },
    'Could not resume the campaign');
}

/** Start a scheduled campaign now instead of at its time. */
export function sendScheduledNow(id: string): Promise<unknown> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/schedule`, { method: 'PATCH', body: JSON.stringify({ sendNow: true }) },
    'Could not start the campaign');
}

/** The workspace time zone (Settings > Workspace), which a campaign's "Send at" is read in, read fresh. `customRole`: from my-access, as the inbox settings may be closed. */
export async function fetchWorkspaceTimeZone(customRole = false): Promise<string> {
  const body = await call<{ settings?: { timezone?: unknown }; time_zone?: unknown }>(customRole ? '/api/account/my-access' : '/api/inbox/settings', { method: 'GET', cache: 'no-store' },
    'Could not load the workspace time zone');
  const zone = customRole ? body.time_zone : body.settings?.timezone;
  if (typeof zone !== 'string' || !zone) throw new Error('Could not load the workspace time zone');
  return zone;
}

/** Cancel a scheduled campaign before it starts. */
export function cancelSchedule(id: string): Promise<unknown> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/schedule`, { method: 'DELETE' }, 'Could not cancel the schedule');
}

/** Messages Meta holds to check the reactions (backlog 70 b), and since when the first; none with the switch off or when it cannot be read. */
export async function heldByMeta(id: string): Promise<{ count: number; since: string | null }> {
  const none = { count: 0, since: null };
  const res = await authFetch(`/api/broadcasts/${encodeURIComponent(id)}/held`).catch(() => null);
  return res?.ok ? { ...none, ...(await res.json().catch(() => null)) } : none;
}

/** "Cancel remaining": stop a sending or paused campaign for good. */
export function cancelRemaining(id: string): Promise<{ cancelled: number; heldForReview: number }> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/cancel-remaining`, { method: 'POST', body: '{}' }, 'Could not cancel the campaign');
}

/**
 * Who a WhatsApp campaign reaches now, by the rules creation applies; the workspace time zone; and the
 * sending number's (the default when none is chosen) daily limit with what it used in the last 24 hours. `ownLimit`: the
 * number's own daily limit (backlog 79), when it has one. `times`: with `when.sendTime`, how the people's own times fall (backlog 92).
 * `numbers`: with `when.numbers`, how many people each number gets, and its own limit (backlog 74).
 */
export function campaignReach(audience: AudienceConfig, whatsappConfigId?: string | null, when?: { sendTime?: SendTime; scheduledAt?: string; numbers?: NumberChoice } | null): Promise<{
  count: number; timeZone: string; dailyLimit?: { perDay: number; sentLast24h: number } | null;
  ownLimit?: { perDay: number; usedToday: number }; times?: SendTimePreview; numbers?: NumberShare[];
}> {
  const { csvText: _text, csvFileName: _file, csvCountryCode: _code, ...rest } = audience;
  void _text; void _file; void _code;
  const body = {
    ...rest,
    // CSV rows need only their number to be counted.
    csvContacts: audience.type === 'csv' ? audience.csvContacts?.map((row) => ({ phone: row.phone })) : undefined,
    allowDuplicates: audience.type === 'csv' && audience.allowDuplicates ? true : undefined,
    consentConfirmed: undefined,
  };
  return call('/api/broadcasts/reach', {
    method: 'POST', body: JSON.stringify({ audience: body, ...(whatsappConfigId ? { whatsappConfigId } : {}), ...(when ?? {}) }),
  }, 'Could not count the audience');
}

/** A campaign's numbers (backlog 74); null when there is nothing to show (one number and switched off) or it could not be read. */
export async function fetchCampaignNumbers(id: string): Promise<CampaignNumbersView | null> {
  const response = await authFetch(`/api/broadcasts/${id}/numbers`, { cache: 'no-store' }).catch(() => null);
  return response?.ok ? await response.json() as CampaignNumbersView : null;
}

/** Gives the waiting people of `from` the number `to`; the caller resumes the campaign. */
export function moveCampaignNumber(id: string, from: string, to: string): Promise<{ moved: number; review: number }> {
  return call(`/api/broadcasts/${id}/numbers`, { method: 'POST', body: JSON.stringify({ from, to }) }, 'Could not move the people');
}

/** The campaign list tools (ie-b): check numbers, paste numbers and link tags. */
export interface CampaignListTools {
  /** The default sending number's country code; null when no number is connected. */
  defaultCountryCode: string | null;
  pasteLimit: number;
}

/** null when the tools are off (404) or could not be read: the wizard then shows nothing new. */
export async function fetchCampaignListTools(): Promise<CampaignListTools | null> {
  const read = () => authFetch('/api/broadcasts/list-tools', { cache: 'no-store' });
  try {
    let response = await read().catch(() => null);
    // Once more after a network or server error; 404 means switched off.
    if (!response || response.status >= 500) response = await read();
    if (!response.ok) return null;
    const body = await response.json() as { default_country_code?: string | null; paste_limit?: number };
    return typeof body.paste_limit === 'number' ? { defaultCountryCode: body.default_country_code ?? null, pasteLimit: body.paste_limit } : null;
  } catch {
    return null;
  }
}

/** What the wizard may offer to personalise safely (v3.1-a). */
export interface CampaignPersonalise {
  /** A fallback text per variable, and what happens to people with a missing value. */
  fallbackValues: boolean;
  /** A picture or file per person, from a CSV column. */
  mediaPerPerson: boolean;
  /** One discount code per person (backlog 341); admins only. */
  oneTimeCodes: boolean;
  /** Campaigns with product templates (backlog 75). */
  productTemplates: boolean;
  /** Who gets the replies to a campaign (backlog 71). */
  replyRouting: boolean;
  /** A time where each person is (backlog 92). */
  localTime: boolean;
  /** One campaign from several numbers (backlog 74). */
  multiNumber: boolean;
  /** Only people who opted in, and only some countries (backlog 72). */
  audienceLimits: boolean;
  /** A saved message, a flow or a later time for an Instagram campaign (backlog 69). */
  instagramContent: boolean;
  /** Each person's recommended product as a value (backlog 357). */
  productPicks: boolean;
}

/** null when all are off (404) or it could not be read: the wizard then shows nothing new. */
export async function fetchCampaignPersonalise(): Promise<CampaignPersonalise | null> {
  const read = () => authFetch('/api/broadcasts/personalise', { cache: 'no-store' });
  try {
    let response = await read().catch(() => null);
    // Once more after a network or server error; 404 means switched off.
    if (!response || response.status >= 500) response = await read();
    if (!response.ok) return null;
    const body = await response.json() as { fallback_values?: boolean; media_per_person?: boolean; one_time_codes?: boolean; product_templates?: boolean; reply_routing?: boolean; local_time?: boolean; multi_number?: boolean; audience_limits?: boolean; instagram_content?: boolean; product_picks?: boolean };
    return { fallbackValues: body.fallback_values === true, mediaPerPerson: body.media_per_person === true, oneTimeCodes: body.one_time_codes === true,
      productTemplates: body.product_templates === true, replyRouting: body.reply_routing === true, localTime: body.local_time === true, multiNumber: body.multi_number === true, audienceLimits: body.audience_limits === true, instagramContent: body.instagram_content === true,
      productPicks: body.product_picks === true };
  } catch {
    return null;
  }
}

/** The products a campaign from this number can show (backlog 75); none given is the default number. */
export async function fetchCampaignProducts({ q, whatsappConfigId }: { q: string; whatsappConfigId?: string }): Promise<{ products: CampaignProductChoice[] }> {
  const params = new URLSearchParams({ q, ...(whatsappConfigId ? { whatsapp_config_id: whatsappConfigId } : {}) });
  const res = await authFetch(`/api/broadcasts/products?${params}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`products ${res.status}`);
  return await res.json() as { products: CampaignProductChoice[] };
}

/** Save pasted numbers as contacts and one list. */
export function createPastedList(input: { text: string; defaultCountryCode: string | null; consentConfirmed: boolean }): Promise<{
  list: { id: string; name: string; member_count: number }; counts: { opted_out: number };
}> {
  return call('/api/lists/pasted', { method: 'POST', body: JSON.stringify(input) }, 'Could not save these numbers');
}

async function readOrNull<T>(url: string): Promise<T | null> {
  try {
    const response = await authFetch(url, { cache: 'no-store' });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

/** The month's estimated campaign spend and limit (ie-e); null when cost caps are off (404) or it could not be read. */
export function fetchWorkspaceCost(): Promise<WorkspaceCost | null> {
  return readOrNull('/api/broadcasts/cost-cap');
}

/** Set (paise) or remove (null) the workspace's monthly limit; admins only. */
export function saveMonthlyCap(monthlyCapMinor: number | null): Promise<WorkspaceCost> {
  return call('/api/broadcasts/cost-cap', { method: 'PUT', body: JSON.stringify({ monthlyCapMinor }) }, 'Could not save the limit');
}

/** Each number's own daily limit of campaign messages (backlog 79); null while there is nothing to show (404) or it could not be read. */
export async function fetchDailyLimits(): Promise<NumberDailyLimit[] | null> {
  return (await readOrNull<{ numbers: NumberDailyLimit[] }>('/api/broadcasts/daily-limit'))?.numbers ?? null;
}

/** Set or remove (null) a number's daily limit; admins only. Returns the numbers as they are now. */
export async function saveDailyLimit(whatsappConfigId: string, perDay: number | null): Promise<NumberDailyLimit[]> {
  return (await call<{ numbers: NumberDailyLimit[] }>('/api/broadcasts/daily-limit', { method: 'PUT', body: JSON.stringify({ whatsappConfigId, perDay }) },
    'Could not save the limit')).numbers;
}

/** One campaign's estimated spend and cap (ie-e); null when cost caps are off or it could not be read. */
export function fetchCampaignCost(id: string): Promise<CampaignCostStatus | null> {
  return readOrNull(`/api/broadcasts/${encodeURIComponent(id)}/cost-cap`);
}

export function saveCampaignCap(id: string, body: { capMinor: number | null } | { allowUnpriced: true }): Promise<CampaignCostStatus> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/cost-cap`, { method: 'PATCH', body: JSON.stringify(body) }, 'Could not save the cost cap');
}

/** A draft as the wizard saves and reopens it (lib/broadcasts/drafts). */
export interface CampaignDraftPayload {
  name: string;
  channel: 'whatsapp' | 'instagram';
  text?: string;
  templateId?: string | null;
  variables?: Record<string, { type: string; value: string; fallback?: string }>;
  headerMediaUrl?: string;
  trackedUrl?: string;
  /** Link tags for the tracked link (ie-b), as typed. */
  utm?: LinkTags;
  sendExtras?: Record<string, unknown>;
  scheduledAt?: string;
  whatsappConfigId?: string | null;
  sendWindow?: { start: number; end: number } | null;
  /** A time where each person is, instead of a send window (backlog 92). */
  sendTime?: SendTime | null;
  /** Several numbers (backlog 74). */
  numbers?: NumberChoice | null;
  /** Tag contacts whose message fails (v1.3-p). */
  failedTag?: { tagId: string; onlyNotOnWhatsapp?: boolean } | null;
  /** The cost cap in paise (ie-e). */
  costCap?: { capMinor: number } | null;
  /** Who gets the replies, and whether chats stay down until then (backlog 71). */
  replies?: ReplyRouting | null;
  quietUntilReply?: boolean;
  /** Version B of an A/B test (v1.4-l), as far as it is filled in. */
  abTest?: {
    templateId: string | null; variables: Record<string, { type: string; value: string; fallback?: string }>;
    headerMediaUrl?: string; sendExtras?: Record<string, unknown>; holdout?: AbHoldoutChoice;
  } | null;
  audience: AudienceConfig;
  /** People with a missing value: skipped or sent empty (v3.1-a). */
  missingValues?: MissingValueMode;
  /** The CSV column with each person's own header file (v3.1-a). */
  headerMediaColumn?: string;
  /** The backup SMS (v2.3-d), once it has a template. */
  fallback?: SavedFallback;
}

/** The backup SMS of a campaign with its counts (v2.3-d); null for a campaign without one. */
export async function fetchCampaignFallback(id: string): Promise<CampaignFallbackView | null> {
  const response = await authFetch(`/api/broadcasts/${encodeURIComponent(id)}/fallback`, { cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Could not load the backup SMS');
  return await response.json() as CampaignFallbackView;
}

/** Save a draft (new, or replacing `id`); returns its id. */
export async function saveCampaignDraft(draft: CampaignDraftPayload, id?: string | null): Promise<string> {
  const { csvText: _text, csvCountryCode: _code, ...audience } = draft.audience;
  void _text; void _code;
  const result = await call<{ id?: unknown }>(id ? `/api/broadcasts/drafts/${encodeURIComponent(id)}` : '/api/broadcasts/drafts', {
    method: id ? 'PUT' : 'POST',
    body: JSON.stringify({ ...draft, audience }),
  }, 'Could not save the draft');
  if (typeof result.id !== 'string') throw new Error('Saving the draft returned no identifier');
  return result.id;
}

/** Remove a draft once the campaign it was finishing is created. */
export function deleteCampaignDraft(id: string): Promise<unknown> {
  return call(`/api/broadcasts/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }, 'Could not remove the draft');
}

export async function loadCampaignDraft(id: string): Promise<CampaignDraftPayload> {
  return (await call<{ draft: CampaignDraftPayload }>(`/api/broadcasts/drafts/${encodeURIComponent(id)}`, { method: 'GET' }, 'Could not open the draft')).draft;
}

/** Send version A or B to the held back people of an A/B campaign (v1.4-m). */
export function releaseAbWinner(id: string, version: 'A' | 'B'): Promise<{ released: number }> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/ab-release`, { method: 'POST', body: JSON.stringify({ version }) }, 'Could not send this version');
}

/** "Create segment from this result" on a campaign report. */
export async function createResultSegment(id: string, result: string): Promise<{ id: string; name: string }> {
  return (await call<{ segment: { id: string; name: string } }>(`/api/broadcasts/${encodeURIComponent(id)}/segment`, {
    method: 'POST', body: JSON.stringify({ result }),
  }, 'Could not create the segment')).segment;
}

/** How many people of a campaign are in each payment group (backlog 347). */
export type PaymentGroupCounts = Record<PaymentGroup, number>;
export interface PaymentGroupContact { id: string; name: string | null; phone: string | null }

/** null when the groups are off (404), not for this member, or unknown because there was no answer; throws when the server failed. */
export async function fetchPaymentGroups(id: string): Promise<PaymentGroupCounts | null> {
  const response = await authFetch(`/api/broadcasts/${encodeURIComponent(id)}/payment-groups`, { cache: 'no-store' }).catch(() => null);
  if (response && response.status >= 500) throw new Error('Could not load the payment groups');
  return response?.ok ? ((await response.json()) as { groups: PaymentGroupCounts }).groups : null;
}

/** 50 people of one payment group, from `offset`. */
export function fetchPaymentGroupContacts(id: string, group: PaymentGroup, offset: number): Promise<{ contacts: PaymentGroupContact[]; total: number }> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/payment-groups?group=${group}&offset=${offset}`,
    { method: 'GET', cache: 'no-store' }, 'Could not load the list');
}

/** Put a finished campaign or a draft in the archive of the Broadcasts list, or take it out (v3.1-c). */
export function archiveCampaign(id: string): Promise<unknown> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/archive`, { method: 'POST', body: '{}' }, 'Could not archive the campaign');
}

export function unarchiveCampaign(id: string): Promise<unknown> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/archive`, { method: 'DELETE' }, 'Could not take the campaign out of the archive');
}

/** Replace a campaign's labels; returns them as stored. */
export async function setCampaignLabels(id: string, labels: readonly string[]): Promise<string[]> {
  return (await call<{ labels: string[] }>(`/api/broadcasts/${encodeURIComponent(id)}/labels`, {
    method: 'PUT', body: JSON.stringify({ labels }),
  }, 'Could not save the labels')).labels;
}

/** An order with its part of the campaign's revenue: the total less refunds. */
export type CampaignOrder = OrderListItem & { net_minor: number };

/** One page of the orders behind a campaign's order count, newest first. */
export function fetchCampaignOrders(id: string, cursor?: string | null): Promise<{
  orders: CampaignOrder[]; next_cursor: string | null; total: number | null; capped: boolean;
}> {
  return call(`/api/broadcasts/${encodeURIComponent(id)}/orders${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    { method: 'GET', cache: 'no-store' }, 'Could not load the orders');
}
