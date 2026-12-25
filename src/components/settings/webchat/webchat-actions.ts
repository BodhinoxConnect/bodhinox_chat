/**
 * The website chat settings' requests as plain functions (the components call them with authFetch,
 * the confirm dialog and the clipboard), so their order and bodies are testable without a browser.
 */
import { parseAllowedDomain } from '@/lib/webchat/config';
import type { AgentRule } from '@/lib/webchat/agent-rules';
import type { WidgetAppearance } from '@/lib/webchat/appearance';
import type { DisplayRules } from '@/lib/webchat/display-rules';
import type { PrechatInput } from '@/lib/webchat/prechat';
import type { InstallCheck } from '@/lib/webchat/install-check';
import type { PopupLead, PopupNumber, PopupRow } from '@/lib/webchat/popup-store';
import type { PopupPatch } from '@/lib/webchat/popups';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';
import { errorMessageKey, type WebchatErrorKey } from './webchat-errors';

type Send = (input: string, init?: RequestInit) => Promise<Response>;
export type ActionResult<T> = { ok: true; value: T } | { ok: false; key: WebchatErrorKey };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function widgetFrom(res: Response, fallback: 'loadFailed' | 'saveFailed'): Promise<ActionResult<WebWidgetDetail>> {
  const body = (await res.json().catch(() => null)) as { widget?: WebWidgetDetail; error?: string } | null;
  if (!res.ok || !body?.widget) return { ok: false, key: errorMessageKey(body?.error, fallback) };
  return { ok: true, value: body.widget };
}

/** The POST body for a new widget: the trimmed name and the first domain if one was typed; null when invalid. */
export function createBody(name: string, domain: string): { name: string; allowed_domains: string[] } | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!domain.trim()) return { name: trimmed, allowed_domains: [] };
  const parsed = parseAllowedDomain(domain);
  return parsed ? { name: trimmed, allowed_domains: [parsed] } : null;
}

export async function createWidgetRequest(send: Send, body: { name: string; allowed_domains: string[] }): Promise<ActionResult<WebWidgetDetail>> {
  try {
    return await widgetFrom(await send('/api/webchat/widgets', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }), 'saveFailed');
  } catch {
    return { ok: false, key: 'saveFailed' };
  }
}

export async function loadWidgetRequest(send: Send, id: string): Promise<ActionResult<WebWidgetDetail>> {
  try {
    return await widgetFrom(await send(`/api/webchat/widgets/${id}`, { cache: 'no-store' }), 'loadFailed');
  } catch {
    return { ok: false, key: 'loadFailed' };
  }
}

/** Only the fields that changed; null when nothing did. */
export function widgetPatch(widget: Pick<WebWidgetDetail, 'name' | 'enabled' | 'allowed_domains'>,
  next: { name: string; enabled: boolean; allowed_domains: string[] }): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  const name = next.name.trim();
  if (name !== widget.name) patch.name = name;
  if (next.enabled !== widget.enabled) patch.enabled = next.enabled;
  if (next.allowed_domains.join(' ') !== widget.allowed_domains.join(' ')) patch.allowed_domains = next.allowed_domains;
  return Object.keys(patch).length ? patch : null;
}

export async function saveWidgetRequest(send: Send, id: string, patch: Record<string, unknown>): Promise<ActionResult<WebWidgetDetail>> {
  try {
    return await widgetFrom(await send(`/api/webchat/widgets/${id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(patch) }), 'saveFailed');
  } catch {
    return { ok: false, key: 'saveFailed' };
  }
}

/** Asks first; sends DELETE only after the person confirms. */
export async function deleteWithConfirm(send: Send, id: string, ask: () => Promise<boolean>):
  Promise<{ status: 'cancelled' } | { status: 'deleted' } | { status: 'failed'; key: WebchatErrorKey }> {
  if (!(await ask())) return { status: 'cancelled' };
  try {
    const res = await send(`/api/webchat/widgets/${id}`, { method: 'DELETE' });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res.ok || !body?.ok) return { status: 'failed', key: errorMessageKey(body?.error, 'saveFailed') };
    return { status: 'deleted' };
  } catch {
    return { status: 'failed', key: 'saveFailed' };
  }
}

/** Copies the install code; false when the clipboard is unavailable or refused. */
export async function copyText(clipboard: Pick<Clipboard, 'writeText'> | undefined, text: string): Promise<boolean> {
  try {
    if (!clipboard) return false;
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** v1.2-w3: switches a widget's visitor uploads on or off (PATCH visitor_uploads). */
export function saveVisitorUploads(send: Send, id: string, on: boolean): Promise<ActionResult<WebWidgetDetail>> {
  return saveWidgetRequest(send, id, { visitor_uploads: on });
}

/** v1.2-w5: saves a widget's whole pre-chat form (PATCH prechat_form). */
export function savePrechatForm(send: Send, id: string, form: PrechatInput): Promise<ActionResult<WebWidgetDetail>> {
  return saveWidgetRequest(send, id, { prechat_form: form });
}

/** v1.2-w6: saves a widget's whole appearance (PATCH appearance). */
export function saveAppearance(send: Send, id: string, appearance: WidgetAppearance): Promise<ActionResult<WebWidgetDetail>> {
  return saveWidgetRequest(send, id, { appearance });
}

/** v1.2-w7: saves a widget's whole display rules (PATCH display_rules). */
export function saveDisplayRules(send: Send, id: string, rules: DisplayRules): Promise<ActionResult<WebWidgetDetail>> {
  return saveWidgetRequest(send, id, { display_rules: rules });
}

/** v1.2-w7: copies a widget (POST duplicate); the copy is switched off. */
export async function duplicateWidgetRequest(send: Send, id: string): Promise<ActionResult<WebWidgetDetail>> {
  try {
    return await widgetFrom(await send(`/api/webchat/widgets/${id}/duplicate`, { method: 'POST' }), 'saveFailed');
  } catch {
    return { ok: false, key: 'saveFailed' };
  }
}

/** GET install-check (v1.2-w4); read-only. */
export async function installCheckRequest(send: Send, id: string): Promise<ActionResult<InstallCheck>> {
  try {
    const res = await send(`/api/webchat/widgets/${id}/install-check`, { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as { install?: InstallCheck; error?: string } | null;
    if (!res.ok || !body?.install) return { ok: false, key: errorMessageKey(body?.error, 'loadFailed') };
    return { ok: true, value: body.install };
  } catch {
    return { ok: false, key: 'loadFailed' };
  }
}

/** The allowed domains a person can open directly (wildcards have no single address). */
export function openableDomains(domains: readonly string[]): string[] {
  return domains.filter((domain) => !domain.startsWith('*.'));
}

/** v1.5-j: a widget's page rules and the agents a rule may pick. */
export interface RuleAgent { id: string; name: string; webchat: boolean }
export interface AgentRulesPayload { rules: AgentRule[]; agents: RuleAgent[] }

/** v1.5-j: GET agent-rules (read-only). */
export async function loadAgentRules(send: Send, widgetId: string): Promise<ActionResult<AgentRulesPayload>> {
  try {
    const res = await send(`/api/webchat/widgets/${widgetId}/agent-rules`, { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as (Partial<AgentRulesPayload> & { error?: string }) | null;
    if (!res.ok || !Array.isArray(body?.rules) || !Array.isArray(body?.agents)) return { ok: false, key: errorMessageKey(body?.error, 'loadFailed') };
    return { ok: true, value: { rules: body.rules, agents: body.agents } };
  } catch {
    return { ok: false, key: 'loadFailed' };
  }
}

/** v1.5-j: PUT agent-rules, the whole ordered list. */
export async function saveAgentRules(send: Send, widgetId: string, rules: AgentRule[]): Promise<ActionResult<AgentRule[]>> {
  try {
    const res = await send(`/api/webchat/widgets/${widgetId}/agent-rules`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ rules }) });
    const body = (await res.json().catch(() => null)) as { rules?: AgentRule[]; error?: string } | null;
    if (!res.ok || !Array.isArray(body?.rules)) return { ok: false, key: errorMessageKey(body?.error, 'saveFailed') };
    return { ok: true, value: body.rules };
  } catch {
    return { ok: false, key: 'saveFailed' };
  }
}

/** v1.5-j: the AI's name and avatar in the widget (PATCH ai_display_name / ai_avatar; null clears). */
export function saveAiIdentity(send: Send, id: string, identity: { ai_display_name: string | null; ai_avatar: string | null }):
  Promise<ActionResult<WebWidgetDetail>> {
  return saveWidgetRequest(send, id, identity);
}

/** v2.2-f: a widget's website pop-ups and the WhatsApp numbers one may open. */
export interface PopupsPayload { popups: PopupRow[]; numbers: PopupNumber[] }

/** GET popups. */
export async function loadPopups(send: Send, widgetId: string): Promise<ActionResult<PopupsPayload>> {
  try {
    const res = await send(`/api/webchat/widgets/${widgetId}/popups`, { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as (Partial<PopupsPayload> & { error?: string }) | null;
    if (!res.ok || !Array.isArray(body?.popups) || !Array.isArray(body?.numbers)) return { ok: false, key: errorMessageKey(body?.error, 'loadFailed') };
    return { ok: true, value: { popups: body.popups, numbers: body.numbers } };
  } catch {
    return { ok: false, key: 'loadFailed' };
  }
}

/** POST a new pop-up (id null, the whole pop-up) or PATCH one. */
export async function savePopup(send: Send, widgetId: string, id: string | null, popup: PopupPatch): Promise<ActionResult<PopupRow>> {
  try {
    const res = await send(`/api/webchat/widgets/${widgetId}/popups${id ? `/${id}` : ''}`,
      { method: id ? 'PATCH' : 'POST', headers: JSON_HEADERS, body: JSON.stringify(popup) });
    const body = (await res.json().catch(() => null)) as { popup?: PopupRow; error?: string } | null;
    if (!res.ok || !body?.popup) return { ok: false, key: errorMessageKey(body?.error, 'saveFailed') };
    return { ok: true, value: body.popup };
  } catch {
    return { ok: false, key: 'saveFailed' };
  }
}

/** Asks first; sends DELETE only after the person confirms. */
export function deletePopupWithConfirm(send: Send, widgetId: string, id: string, ask: () => Promise<boolean>) {
  return deleteWithConfirm(send, `${widgetId}/popups/${id}`, ask);
}

/** GET leads: the newest 50 codes of one pop-up. */
export async function loadPopupLeads(send: Send, widgetId: string, id: string): Promise<ActionResult<PopupLead[]>> {
  try {
    const res = await send(`/api/webchat/widgets/${widgetId}/popups/${id}/leads`, { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as { leads?: PopupLead[]; error?: string } | null;
    if (!res.ok || !Array.isArray(body?.leads)) return { ok: false, key: errorMessageKey(body?.error, 'loadFailed') };
    return { ok: true, value: body.leads };
  } catch {
    return { ok: false, key: 'loadFailed' };
  }
}
