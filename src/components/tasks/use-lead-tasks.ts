'use client';

/** The open tasks on one contact, deal or chat (v1.3-i). Every list on the page reloads when one of them changes a task. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiRequest } from '@/components/appointments/shared';
import type { LeadTaskDto } from './task-form';

export const TASKS_CHANGED = 'bodhinox:tasks-changed';
export const announceTasksChanged = () => window.dispatchEvent(new Event(TASKS_CHANGED));

/** Tasks one list loads; a full list may have more behind it. */
export const LEAD_TASKS_LIMIT = 50;
export const leadTaskCount = (count: number): string => (count >= LEAD_TASKS_LIMIT ? `${LEAD_TASKS_LIMIT}+` : String(count));

export interface LeadTaskFilter { contactId?: string; dealId?: string; conversationId?: string }

export function leadTasksUrl({ contactId, dealId, conversationId }: LeadTaskFilter): string {
  const params = new URLSearchParams({ scope: 'all', status: 'open', limit: String(LEAD_TASKS_LIMIT) });
  if (contactId) params.set('contact_id', contactId);
  if (dealId) params.set('deal_id', dealId);
  if (conversationId) params.set('conversation_id', conversationId);
  return `/api/tasks?${params}`;
}

/** tasks is null until the first answer and after a failed one. Key the component by what the filter names. */
export function useLeadTasks(filter: LeadTaskFilter) {
  const url = leadTasksUrl(filter);
  const [tasks, setTasks] = useState<LeadTaskDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++request.current;
    const r = await apiRequest<{ tasks: LeadTaskDto[] }>(url);
    // An older answer never replaces a newer one.
    if (turn !== request.current) return;
    setFailed(!r.ok);
    setTasks(r.ok ? r.data.tasks ?? [] : null);
  }, [url]);
  useEffect(() => {
    const onChange = () => void reload();
    onChange();
    window.addEventListener(TASKS_CHANGED, onChange);
    return () => window.removeEventListener(TASKS_CHANGED, onChange);
  }, [reload]);
  return { tasks, failed, reload };
}
