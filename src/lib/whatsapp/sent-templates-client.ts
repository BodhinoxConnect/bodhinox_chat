/** Browser side of GET /api/whatsapp/templates/sent: the templates of messages already sent, hidden ones too. */
import { authFetch } from '@/lib/auth/client';
import type { MessageTemplate } from '@/types';
import type { SentIn } from './sent-templates';

/** shortcut: one request, 100 names (MAX_SENT_NAMES); split it if one chat ever shows more different templates than that. */
export async function fetchSentTemplates(where: SentIn, names: readonly string[]): Promise<MessageTemplate[]> {
  const query = new URLSearchParams(where);
  for (const name of names.slice(0, 100)) query.append('name', name);
  const res = await authFetch(`/api/whatsapp/templates/sent?${query}`);
  if (!res.ok) throw new Error('Sent templates could not be loaded');
  return ((await res.json()) as { templates: MessageTemplate[] }).templates;
}
