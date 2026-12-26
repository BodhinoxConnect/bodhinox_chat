// One inbox setting saved by its own card (A04): the stored settings are read again right before the save, and the other
// cards' settings are left out, so a card that was opened earlier never undoes a newer choice.
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { OTHER_CARD_INBOX_KEYS } from '@/types';

export type InboxSettingsAnswer = { settings: WorkspaceInboxSettings; close_tools_available?: boolean; inbox_rules_available?: boolean; team_tools_available?: boolean;
  wait_reply_available?: boolean; wait_reply_suggestion?: string };

export async function readInboxSettings(): Promise<InboxSettingsAnswer> {
  const res = await authFetch('/api/inbox/settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('load failed');
  return (await res.json()) as InboxSettingsAnswer;
}

/** The PUT body: the stored settings without the other cards' ones (kept as stored), plus the changed one. */
export function ownSettingBody(stored: WorkspaceInboxSettings, patch: Partial<WorkspaceInboxSettings>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...stored };
  for (const key of OTHER_CARD_INBOX_KEYS) delete body[key];
  return { ...body, ...patch };
}

/** Saves what `change` makes of the stored settings; throws an Error whose message is the server's code. */
export async function saveInboxSetting(change: (stored: WorkspaceInboxSettings) => Partial<WorkspaceInboxSettings>): Promise<WorkspaceInboxSettings> {
  const { settings: stored } = await readInboxSettings();
  return (await callInbox<InboxSettingsAnswer>('/api/inbox/settings', 'PUT', ownSettingBody(stored, change(stored)))).settings;
}

/** A write to one of the inbox routes; throws an Error whose message is the server's code. */
export async function callInbox<T>(url: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown): Promise<T> {
  const res = await authFetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const answer = (await res.json().catch(() => ({}))) as T & { code?: unknown };
  if (!res.ok) throw new Error(typeof answer.code === 'string' ? answer.code : 'failed');
  return answer;
}
