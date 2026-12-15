/**
 * The website chat settings' requests as plain functions (the components call them with authFetch,
 * the confirm dialog and the clipboard), so their order and bodies are testable without a browser.
 */
import { parseAllowedDomain } from '@/lib/webchat/config';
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
