'use client';

// v2.3-a: what the SMS settings screens share: the calls to /api/sms, the plain text of every refusal code, and following one test SMS.
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import type { SmsConnectionDto } from '@/lib/sms/connection';
import type { SmsMessageDto } from '@/lib/sms/send';
import type { SmsSenderDto, SmsTemplateDto } from '@/lib/sms/templates';

export interface SmsData { connection: SmsConnectionDto | null; senders: SmsSenderDto[]; templates: SmsTemplateDto[]; messages: SmsMessageDto[] }

/**
 * What the member may do here. With a custom role each part follows the area of its route (route-areas.ts); without one all of it follows the
 * member's own role: an admin has everything, an agent `readTemplates` only, a viewer nothing.
 */
export interface SmsRights {
  /** The connection and the senders. */
  channels: boolean;
  readTemplates: boolean;
  /** A template is made for one of the senders, so its form needs `channels` too. */
  editTemplates: boolean;
  /** Sending a test and reading what was sent. */
  send: boolean;
}
export function useSmsRights(): SmsRights {
  const channels = useCan('edit-settings', 'channels');
  const readTemplates = useCan('send-messages', 'templates');
  const editTemplates = useCan('edit-settings', 'templates') && channels;
  const send = useCan('edit-settings', 'chats');
  return useMemo(() => ({ channels, readTemplates, editTemplates, send }), [channels, readTemplates, editTemplates, send]);
}

export type SmsAnswer<T> = { ok: true; data: T } | { ok: false; status: number; code: string; variable: string | null };

/** Refusals that carry no code of ours, by their HTTP status. */
const STATUS_CODES: Record<number, string> = { 402: 'plan_limit', 403: 'forbidden', 429: 'too_many' };

/** One call. `status` 0: no answer at all, so nobody knows whether the server did the work. */
export async function callSms<T>(path: string, method = 'GET', body?: unknown): Promise<SmsAnswer<T>> {
  try {
    const res = await authFetch(`/api/sms/${path}`, body === undefined ? { method, cache: 'no-store' }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) return { ok: true, data: (await res.json()) as T };
    const json = (await res.json().catch(() => ({}))) as { code?: unknown; variable?: unknown };
    return { ok: false, status: res.status, code: typeof json?.code === 'string' ? json.code : STATUS_CODES[res.status] ?? 'generic',
      variable: typeof json?.variable === 'string' ? json.variable : null };
  } catch {
    return { ok: false, status: 0, code: 'generic', variable: null };
  }
}

/** Everything the page shows, asking only for what the member may read. 'off': SMS_ENABLED is not on. */
export async function loadSms({ channels, readTemplates, send }: SmsRights): Promise<SmsData | 'off' | 'failed'> {
  const [connection, senders, templates, messages] = await Promise.all([
    channels ? callSms<Pick<SmsData, 'connection'>>('connection') : null,
    channels ? callSms<Pick<SmsData, 'senders'>>('senders') : null,
    readTemplates ? callSms<Pick<SmsData, 'templates'>>('templates') : null,
    send ? callSms<Pick<SmsData, 'messages'>>('messages') : null,
  ]);
  const data: SmsData = { connection: null, senders: [], templates: [], messages: [] };
  for (const answer of [connection, senders, templates, messages]) {
    if (!answer) continue;
    if (!answer.ok) return answer.status === 404 ? 'off' : 'failed';
    Object.assign(data, answer.data);
  }
  return data;
}

/** The plain text of a refusal code; an unknown one reads as "something went wrong". */
export function useSmsErrorText(): (code: string, variable?: string | null) => string {
  const t = useTranslations('Sms');
  return (code, variable) => {
    const text = t.has(`errors.${code}`) ? t(`errors.${code}`) : t.has(`reasons.${code}`) ? t(`reasons.${code}`) : t('errors.generic');
    return variable ? t('errors.withVariable', { variable, text }) : text;
  };
}

/** One change at a time; a refusal is shown and gives null. */
export function useSmsChange() {
  const errorText = useSmsErrorText();
  const [busy, setBusy] = useState(false);
  const change = async <T = Record<string, unknown>>(path: string, method: string, body?: unknown): Promise<T | null> => {
    setBusy(true);
    const answer = await callSms<T>(path, method, body);
    setBusy(false);
    if (answer.ok) return answer.data;
    toast.error(errorText(answer.code, answer.variable));
    return null;
  };
  return { busy, change };
}

/** Where a test SMS can still move by itself; at any other state the screen stops asking. */
export const smsMoving = (status: SmsMessageDto['status']) => status === 'queued' || status === 'accepted';
/** Every 3 seconds, for 2 minutes. */
export const FOLLOW_EVERY_MS = 3000;
export const FOLLOW_TURNS = 40;

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Asks for the state of one SMS until it is settled or unclear ('settled'), the time is over ('timeout') or the window closed ('stopped').
 * A question without an answer is asked again on the next turn.
 */
export async function followSms(id: string, onMessage: (message: SmsMessageDto) => void, signal: AbortSignal, wait = pause): Promise<'settled' | 'timeout' | 'stopped'> {
  for (let turn = 0; turn < FOLLOW_TURNS; turn += 1) {
    await wait(FOLLOW_EVERY_MS);
    if (signal.aborted) return 'stopped';
    const answer = await callSms<{ messages: SmsMessageDto[] }>(`messages?id=${encodeURIComponent(id)}`);
    if (signal.aborted) return 'stopped';
    const message = answer.ok ? answer.data.messages[0] : undefined;
    if (!message) continue;
    onMessage(message);
    if (!smsMoving(message.status)) return 'settled';
  }
  return 'timeout';
}
