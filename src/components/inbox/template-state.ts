'use client';

// The member's starred and recently used templates in the picker (A02, 232), from /api/whatsapp/templates/state.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { authFetch } from '@/lib/auth/client';

const ENDPOINT = '/api/whatsapp/templates/state';
export const RECENT_SHOWN = 5;
/** The list waits this long for the stars, then shows without them; they come when the answer does. */
const WAIT_MS = 2_000;

/** Template ids, newest first. */
export interface TemplateState {
  starred: string[];
  recent: string[];
}

export const NO_STARS: TemplateState = { starred: [], recent: [] };

const save = (body: object) => authFetch(ENDPOINT, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Call only while composerTools is on, after a send that worked. A failure is silent: the message has gone. */
export async function reportTemplateUsed(templateId: string): Promise<void> {
  try {
    await save({ template_id: templateId, used: true });
  } catch {
    // The template is only missing from "Recently used".
  }
}

export type TemplateSection = 'starred' | 'recent' | 'all';

/**
 * The listed templates in the picker's order: starred, then the last 5 used, then the rest as they were. Each is shown
 * once, so a starred one is not repeated under recent. Ids of templates that are not listed are left out.
 */
export function orderTemplates<T extends { id: string }>(listed: readonly T[], state: TemplateState): { template: T; section: TemplateSection }[] {
  const byId = new Map(listed.map((template) => [template.id, template]));
  const known = (ids: string[]) => ids.flatMap((id) => byId.get(id) ?? []);
  const starred = known(state.starred);
  const recent = known(state.recent).slice(0, RECENT_SHOWN).filter((template) => !starred.includes(template));
  const top = new Set([...starred, ...recent]);
  return [
    ...starred.map((template) => ({ template, section: 'starred' as const })),
    ...recent.map((template) => ({ template, section: 'recent' as const })),
    ...listed.filter((template) => !top.has(template)).map((template) => ({ template, section: 'all' as const })),
  ];
}

/**
 * Read each time the picker opens. `loading` until the answer is there, so rows never move under the pointer: a click on a
 * template without variables sends it. `state` is null while off, before a late answer or after a failed read. `inPlace`: the
 * answer came late, so the stars show but the list keeps its normal order until the member changes one.
 */
export function useTemplateState(enabled: boolean) {
  const t = useTranslations('Inbox.quickReplyFavourites');
  const [state, setState] = useState<TemplateState | null>(null);
  const [loading, setLoading] = useState(true);
  const [inPlace, setInPlace] = useState(false);
  const pending = useRef(new Set<string>());

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let late = false;
    setLoading(true);
    setInPlace(false);
    const timer = setTimeout(() => {
      late = true;
      setState(null);
      setLoading(false);
    }, WAIT_MS);
    void (async () => {
      let next: TemplateState | null = null;
      try {
        const res = await authFetch(ENDPOINT, { cache: 'no-store' });
        if (res.ok) next = (await res.json()) as TemplateState;
      } catch {
        // The list keeps its normal order, without stars.
      }
      if (!live) return;
      clearTimeout(timer);
      setInPlace(late);
      setState(next);
      setLoading(false);
    })();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [enabled]);

  const setStarred = useCallback(async (id: string, starred: boolean) => {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    const apply = (value: boolean) => setState((prev) => prev && {
      ...prev, starred: [...(value ? [id] : []), ...prev.starred.filter((other) => other !== id)],
    });
    apply(starred);
    setInPlace(false);
    try {
      if (!(await save({ template_id: id, starred })).ok) throw new Error();
    } catch {
      apply(!starred);
      toast.error(t('failed'));
    } finally {
      pending.current.delete(id);
    }
  }, [t]);

  return { state: enabled ? state : null, inPlace, loading: enabled && loading, setStarred };
}
