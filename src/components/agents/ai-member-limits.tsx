'use client';
import { authFetch } from "@/lib/auth/client";

// Settings → AI usage → By team member (backlog 367): each member's AI tokens this month and their monthly limit, and one limit for
// every member without an own one. Admins and owners only (GET/PUT /api/ai/usage/members). Shows nothing while
// MEMBER_AI_LIMITS_ENABLED is off (404) or when the server refuses the role (403).

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { parseLimit } from '@/components/ai/features/features-view';
import { Meter, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { GroupedList, groupedControl } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { MemberLimitsView } from '@/lib/ai/member-limits';
import { cn } from '@/lib/utils';

/** The row being changed: a member's id, or EVERYONE. */
const EVERYONE = 'everyone';
const rowId = (key: string) => `ai-member-limit-${key}`;

export function MemberLimitRows({ view, editing, busy, onEdit, onSave }: {
  view: MemberLimitsView; editing: string | null; busy: boolean;
  onEdit: (key: string | null) => void; onSave: (userId: string | null, tokens: number | null) => void;
}) {
  const t = useTranslations('AiUsage.members');
  const number = useFormatter().number;
  const row = (key: string, title: string, detail: React.ReactNode, current: number | null, removeText: string) => {
    const open = editing === key;
    return (
      <div key={key} className={ROW_HAIRLINE}>
        <button type="button" id={rowId(key)} aria-expanded={open} onClick={() => onEdit(open ? null : key)}
          className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-start transition-colors duration-150 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50">
          <span className="min-w-0 flex-1 space-y-1">
            <span className="block text-body [overflow-wrap:anywhere]">{title}</span>
            {detail}
          </span>
          <Pencil aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </button>
        {open && <LimitForm id={rowId(key)} title={title} current={current} removeText={removeText} busy={busy}
          onSave={(tokens) => onSave(key === EVERYONE ? null : key, tokens)} onCancel={() => onEdit(null)} />}
      </div>
    );
  };
  return (
    <GroupedList header={t('title')} footer={t('hint')}>
      {row(EVERYONE, t('everyone'), (
        <span className="block text-subhead text-muted-foreground tabular-nums">
          {view.default_limit === null ? t('none') : t('value', { limit: number(view.default_limit) })} · {t('everyoneHint')}
        </span>
      ), view.default_limit, t('none'))}
      {view.members.map((m) => {
        const limit = m.limit ?? view.default_limit;
        const name = m.name || m.user_id.slice(0, 8);
        return row(m.user_id, name, (
          <>
            <span className="flex flex-wrap justify-between gap-x-3 text-subhead text-muted-foreground tabular-nums">
              <span>{limit === null ? t('unlimited', { used: number(m.used) }) : t('used', { used: number(m.used), limit: number(limit) })}</span>
              {limit !== null && m.used >= limit && <span className="font-medium text-destructive">{t('reached')}</span>}
            </span>
            {limit !== null && <Meter pct={Math.floor((m.used / limit) * 100)} label={t('meter', { name })} />}
          </>
        ), m.limit, t('useEveryone'));
      })}
    </GroupedList>
  );
}

function LimitForm({ id, title, current, removeText, busy, onSave, onCancel }: {
  id: string; title: string; current: number | null; removeText: string; busy: boolean;
  onSave: (tokens: number | null) => void; onCancel: () => void;
}) {
  const t = useTranslations('AiStudio');
  const [text, setText] = useState(current === null ? '' : String(current));
  const [error, setError] = useState<'invalid' | 'min' | 'max' | null>(null);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseLimit(text);
    setError(parsed.ok ? null : parsed.error);
    if (parsed.ok) onSave(parsed.value);
  };
  return (
    <form className="flex flex-col gap-2.5 px-4 pt-2 pb-3" noValidate aria-label={title} onSubmit={submit}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}>
      <div className="space-y-1">
        <Label htmlFor={`${id}-input`}>{t('budget.limitLabel')}</Label>
        <Input id={`${id}-input`} inputMode="numeric" value={text} autoFocus aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className={cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2 tabular-nums md:text-[15px]')}
          onChange={(e) => setText(e.target.value)} />
        {error && <p id={`${id}-error`} className="text-footnote font-medium text-destructive" role="alert">{t(`budget.errors.${error}`)}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy}>{t('budget.saveLimit')}</Button>
        {current !== null && <Button type="button" size="sm" variant="outline" className="h-auto min-h-11 whitespace-normal sm:min-h-8" disabled={busy} onClick={() => onSave(null)}>{removeText}</Button>}
        <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}

/** The view; 'hidden' while the switch is off or for a role that may not see it; 'failed' otherwise. */
export async function loadMemberLimits(): Promise<MemberLimitsView | 'hidden' | 'failed'> {
  const res = await authFetch('/api/ai/usage/members', { cache: 'no-store' }).catch(() => null);
  if (res?.status === 404 || res?.status === 403) return 'hidden';
  return (res?.ok && await res.json().catch(() => null) as MemberLimitsView | null) || 'failed';
}

export function AiMemberLimits() {
  const t = useTranslations('AiUsage.members');
  const tStudio = useTranslations('AiStudio');
  const [view, setView] = useState<MemberLimitsView | 'hidden' | 'failed'>('hidden');
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => { void loadMemberLimits().then(setView); }, []);
  useEffect(load, [load]);

  // Closing a form gives the keyboard back to its row.
  const edit = (key: string | null) => {
    if (key === null && editing !== null) document.getElementById(rowId(editing))?.focus();
    setEditing(key);
  };
  const save = async (userId: string | null, tokens: number | null) => {
    setBusy(true);
    const res = await authFetch('/api/ai/usage/members', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, monthly_tokens: tokens }),
    }).catch(() => null);
    const next = res?.ok ? await res.json().catch(() => null) as MemberLimitsView | null : null;
    setBusy(false);
    if (!next) return void toast.error(tStudio('common.failed'));
    setView(next);
    edit(null);
  };

  if (view === 'hidden') return null;
  if (view === 'failed') return <InlineError message={t('loadFailed')} onRetry={load} />;
  return <MemberLimitRows view={view} editing={editing} busy={busy} onEdit={edit} onSave={(userId, tokens) => void save(userId, tokens)} />;
}
