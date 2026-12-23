// The browser side of chat export (v3.0-f): the calls behind the export window, and saving a file.
import { authFetch } from '@/lib/auth/client';
import type { ChatExport } from '@/lib/inbox/chat-export';
import type { ChatExportFormat } from '@/lib/inbox/chat-export-switch';

export interface ChatExportOptions {
  exports: ChatExport[];
  emailAvailable: boolean;
  formats: ChatExportFormat[];
  syncLimit: number;
  mediaLimitMb: number;
  linkHours: number;
}

export interface ChatExportChoices {
  format: ChatExportFormat;
  /** Local days (YYYY-MM-DD) or ''. */
  from: string;
  to: string;
  media: boolean;
  email: boolean;
}

/** The errors the window has words for (Inbox.chatExport.errors); anything else is `failed`. */
export const CHAT_EXPORT_ERRORS = ['not_found', 'invalid_request', 'too_large', 'too_many_pending', 'storage_not_configured', 'email_unavailable',
  'not_ready', 'not_available', 'rate_limited', 'failed'] as const;
export type ChatExportErrorKey = (typeof CHAT_EXPORT_ERRORS)[number];

export class ChatExportRequestError extends Error {
  constructor(readonly key: ChatExportErrorKey) {
    super(key);
    this.name = 'ChatExportRequestError';
  }
}

async function failure(res: Response): Promise<ChatExportRequestError> {
  const code = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
  if ((CHAT_EXPORT_ERRORS as readonly unknown[]).includes(code)) return new ChatExportRequestError(code as ChatExportErrorKey);
  return new ChatExportRequestError(res.status === 429 ? 'rate_limited' : 'failed');
}

export const chatExportErrorKey = (error: unknown): ChatExportErrorKey => (error instanceof ChatExportRequestError ? error.key : 'failed');

/** Saves a download response as a file; returns its name. */
export async function saveResponse(res: Response): Promise<string> {
  const blob = await res.blob();
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'chat.csv';
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return name;
}

/** The window's choices and the member's exports of this chat; null while chat export v2 is switched off. */
export async function loadChatExports(conversationId: string): Promise<ChatExportOptions | null> {
  const res = await authFetch(`/api/chat-exports?conversation=${encodeURIComponent(conversationId)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw await failure(res);
  return (await res.json()) as ChatExportOptions;
}

/** Whether these choices are prepared in the background rather than downloaded at once. */
export const needsPreparing = (choices: Pick<ChatExportChoices, 'media' | 'email'>): boolean => choices.media || choices.email;

async function prepare(conversationId: string, choices: ChatExportChoices): Promise<ChatExport> {
  const { from, to, ...rest } = choices;
  const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/exports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...rest, ...(from && { from }), ...(to && { to }) }),
  });
  if (!res.ok) throw await failure(res);
  return ((await res.json()) as { export: ChatExport }).export;
}

export type ChatExportResult =
  | { kind: 'saved'; name: string }
  /** `long`: asked as a download, but the chat is too long for one. */
  | { kind: 'queued'; created: ChatExport; long: boolean };

/** Downloads the chat, or asks for it to be prepared when the choices or its length need that. */
export async function exportChat(conversationId: string, choices: ChatExportChoices, save: (res: Response) => Promise<string> = saveResponse): Promise<ChatExportResult> {
  if (needsPreparing(choices)) return { kind: 'queued', created: await prepare(conversationId, choices), long: false };
  const query = new URLSearchParams({ format: choices.format, ...(choices.from && { from: choices.from }), ...(choices.to && { to: choices.to }) });
  const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/export?${query}`, { cache: 'no-store' });
  if (res.ok) return { kind: 'saved', name: await save(res) };
  const error = await failure(res);
  if (error.key === 'too_large') return { kind: 'queued', created: await prepare(conversationId, choices), long: true };
  throw error;
}

/** Downloads one prepared export. */
export async function downloadChatExport(id: string): Promise<string> {
  const res = await authFetch(`/api/chat-exports/${encodeURIComponent(id)}/download`, { cache: 'no-store' });
  if (!res.ok) throw await failure(res);
  return saveResponse(res);
}

/** Whether the list still changes by itself, so the window keeps asking. */
export const exportsPending = (exports: readonly Pick<ChatExport, 'status'>[]): boolean =>
  exports.some((item) => item.status === 'queued' || item.status === 'running');

export const CHAT_EXPORT_POLL_MS = 5_000;

/** Asks again every few seconds while something is being prepared; returns how to stop. */
export function pollWhilePending(exports: readonly Pick<ChatExport, 'status'>[], reload: () => void): (() => void) | undefined {
  if (!exportsPending(exports)) return undefined;
  const timer = setInterval(reload, CHAT_EXPORT_POLL_MS);
  return () => clearInterval(timer);
}
