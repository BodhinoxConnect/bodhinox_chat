'use client';

// "Suggested by AI from a call" (v3.4-b), on the contact page and in the inbox's contact panel: what the AI heard in a recorded call
// that differs from what the contact has. The server decides who sees one (empty while AI_CONTACT_DETAILS_V2_ENABLED is off) and who may
// decide (can_decide). "Use" names the value shown here, so an edit made since then is never replaced: 409, and the card loads again.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { AiContactSuggestion, SuggestionDecision } from '@/lib/contacts/ai-suggestions';
import { useFormatter } from '@/lib/format/use-formatter';
import { cn } from '@/lib/utils';

interface Suggestions { items: AiContactSuggestion[]; canDecide: boolean }
type Problem = 'changed' | 'decided' | 'notWritable' | 'gone' | 'failed';
const PROBLEMS: Record<string, Problem> = { changed: 'changed', decided: 'decided', not_writable: 'notWritable', not_found: 'gone' };

/** The waiting suggestions, or null when they could not be read. */
async function loadSuggestions(contactId: string): Promise<Suggestions | null> {
  try {
    const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/ai-suggestions`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json()) as { suggestions: AiContactSuggestion[]; can_decide: boolean };
    return { items: body.suggestions, canDecide: body.can_decide };
  } catch {
    return null;
  }
}

/** Null when done, else what went wrong. */
async function sendDecision(contactId: string, { id, current }: AiContactSuggestion, action: SuggestionDecision): Promise<Problem | null> {
  try {
    const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/ai-suggestions/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'use' ? { action, current } : { action }),
    });
    if (res.ok) return null;
    const body = (await res.json().catch(() => null)) as { code?: string } | null;
    return PROBLEMS[body?.code ?? ''] ?? 'failed';
  } catch {
    return 'failed';
  }
}

/** The card itself. `busy`: a decision is on its way; the buttons keep the keyboard focus meanwhile. */
export function AiSuggestionsList({ items, canDecide, busy, compact = false, onDecide }: Suggestions & {
  busy: boolean;
  /** In the inbox's narrow panel. */
  compact?: boolean;
  onDecide: (item: AiContactSuggestion, action: SuggestionDecision) => void;
}) {
  const t = useTranslations('Contacts.aiSuggestions');
  const tf = useTranslations('Contacts.redesign.fields');
  const format = useFormatter();
  const Heading = compact ? 'h3' : 'h2';
  const nameOf = ({ field, field_name }: AiContactSuggestion) =>
    field === 'name' || field === 'email' || field === 'company' ? tf(field) : field_name ?? '';
  return (
    <section aria-labelledby="ai-suggestions-title">
      <Heading id="ai-suggestions-title" className={compact ? 'mb-1.5 text-[13px] font-semibold' : 'mb-2 px-4 text-headline text-foreground'}>{t('title')}</Heading>
      {/* The same surface as its neighbours: a group of the contact page, an inset card of the inbox's panel. */}
      <ul {...(compact ? { 'data-panel-card': '' } : { 'data-slot': 'grouped-list-group' })}
        className={cn('overflow-hidden', compact ? 'rounded-xl bg-card ring-1 ring-border/80' : GROUP_SURFACE)}>
        {items.map((item) => {
          const field = nameOf(item);
          return (
            <li key={item.id} data-ai-suggestion={item.id} tabIndex={-1}
              className={cn(ROW_HAIRLINE, 'space-y-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset', compact ? 'px-3 py-2.5 not-first:before:start-3' : 'px-4 py-3')}>
              <p dir="auto" className="text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">{field}</p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-5 [&_dd]:[overflow-wrap:anywhere]">
                <dt className="text-muted-foreground">{t('now')}</dt>
                {item.current === null ? <dd className="text-muted-foreground">{t('empty')}</dd> : <dd dir="auto">{item.current}</dd>}
                <dt className="text-muted-foreground">{t('heard')}</dt>
                <dd dir="auto" className="font-medium">{item.value}</dd>
              </dl>
              <p className="text-xs text-muted-foreground">{t('from', { date: format.dateTime(new Date(item.call_started_at), { dateStyle: 'medium' }) })}</p>
              {/* Not filled: the page has its one filled button, and there can be many of these. */}
              {canDecide && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" className="text-primary hover:text-primary pointer-coarse:min-h-11 aria-disabled:opacity-50" aria-disabled={busy} aria-label={t('useLabel', { field })} onClick={() => onDecide(item, 'use')}>{t('use')}</Button>
                  <Button size="sm" variant="outline" className="pointer-coarse:min-h-11 aria-disabled:opacity-50" aria-disabled={busy} aria-label={t('dismissLabel', { field })} onClick={() => onDecide(item, 'dismiss')}>{t('dismiss')}</Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Loads the suggestions of a contact and draws the card; nothing to see when there are none. Give it a key per contact. */
export function AiSuggestionsCard({ contactId, refreshToken, compact, className, onUsed }: {
  contactId: string;
  /** Loads the list again when it changes: the contact was edited, so the value it has now is another one. */
  refreshToken?: string | number;
  compact?: boolean;
  className?: string;
  /** A suggestion was written to the contact. */
  onUsed?: () => void;
}) {
  const t = useTranslations('Contacts.aiSuggestions');
  const [list, setList] = useState<Suggestions>({ items: [], canDecide: false });
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const request = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const focusAt = useRef<number | null>(null);

  /** The newest read wins. */
  const load = useCallback((show: (next: Suggestions) => void) => {
    const mine = ++request.current;
    return loadSuggestions(contactId).then((next) => {
      if (next && mine === request.current) show(next);
      return next;
    });
  }, [contactId]);
  useEffect(() => { void load(setList); }, [load, refreshToken]);

  // The decided row took the focus with it: on to the one now in its place, or to where the card was.
  useEffect(() => {
    const at = focusAt.current;
    if (busy || at === null) return;
    focusAt.current = null;
    const rows = root.current?.querySelectorAll<HTMLElement>('[data-ai-suggestion]');
    (rows?.[Math.min(at, rows.length - 1)] ?? root.current)?.focus();
  }, [busy]);

  async function decide(item: AiContactSuggestion, action: SuggestionDecision) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNote(null);
    const hadFocus = root.current?.contains(document.activeElement);
    const problem = await sendDecision(contactId, item, action);
    const next = await load(setList);
    const left = next?.items ?? (problem ? list.items : list.items.filter((x) => x.id !== item.id));
    if (!next) setList((prev) => ({ ...prev, items: left }));
    // Without a card there is no place for the text.
    if (problem && !left.length) toast.error(t(`errors.${problem}`));
    else setNote({ text: t(problem ? `errors.${problem}` : action === 'use' ? 'used' : 'dismissed'), problem: !!problem });
    if (hadFocus && !left.some((x) => x.id === item.id) && (document.activeElement === document.body || root.current?.contains(document.activeElement)))
      focusAt.current = list.items.findIndex((x) => x.id === item.id);
    working.current = false;
    setBusy(false);
    if (!problem && action === 'use') onUsed?.();
  }

  const shown = list.items.length > 0;
  return (
    <div ref={root} tabIndex={-1} data-testid="ai-suggestions" className={cn('outline-none', shown ? className : 'sr-only')}>
      {shown && <AiSuggestionsList {...list} busy={busy} compact={compact} onDecide={(item, action) => void decide(item, action)} />}
      {/* Always here, so that a screen reader hears it change. */}
      <p role="status" className={shown && note?.problem ? cn('mt-1.5 text-footnote font-medium text-destructive', !compact && 'px-4') : 'sr-only'}>
        {note?.text ?? (shown ? t('waiting', { count: list.items.length }) : '')}
      </p>
    </div>
  );
}
