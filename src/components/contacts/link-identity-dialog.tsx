'use client';
// Phase 11 (CRM-02): an admin links an Instagram identity to another contact.
// Nothing is matched automatically; the admin picks the target and confirms a
// message naming both contacts. The server re-checks everything.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Check, Loader2, Search } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';

export interface LinkableIdentity {
  id: string;
  label: string;
}

interface Candidate {
  id: string;
  name: string | null;
  phone: string | null;
}

interface LinkIdentityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contactId: string;
  identity: LinkableIdentity | null;
  onLinked: () => void;
}

const NOTE_MAX = 200;

export function LinkIdentityDialog({ open, onOpenChange, contactId, identity, onLinked }: LinkIdentityDialogProps) {
  const t = useTranslations('Contacts.identity');
  const [query, setQuery] = useState('');
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [target, setTarget] = useState<Candidate | null>(null);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setCandidates([]);
      setTarget(null);
      setNote('');
    }
  }, [open]);

  useEffect(() => {
    const term = query.trim();
    if (!open || term.length < 2) {
      setCandidates([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      const escaped = term.replace(/[\\%_]/g, (m) => `\\${m}`);
      const { data } = await createClient()
        .from('contacts')
        .select('id,name,phone')
        .ilike('name', `%${escaped}%`)
        .neq('id', contactId)
        .order('name')
        .limit(20);
      if (!cancelled) {
        setCandidates((data ?? []) as Candidate[]);
        setSearching(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, contactId]);

  const targetLabel = (c: Candidate) => c.name || c.phone || t('unnamed');

  async function confirm() {
    if (!identity || !target) return;
    setSaving(true);
    try {
      const res = await authFetch(`/api/contacts/${contactId}/identities/link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity_id: identity.id, target_contact_id: target.id, note: note.trim() || null }),
      });
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        toast.error(body?.message || t('failed'));
        return;
      }
      toast.success(t('linked'));
      onOpenChange(false);
      onLinked();
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle>{t('link')}</DialogTitle>
          <DialogDescription>{t('linkHint')}</DialogDescription>
        </DialogHeader>
        <div className="slim-scroll min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto border-y border-separator bg-muted/40 px-4 py-4">
          <GroupedList
            header={<Label htmlFor="identity-link-search" className="text-[13px] text-muted-foreground">{t('pickContact')}</Label>}
          >
            <div className="relative border-b border-separator p-1.5">
              <Search className="pointer-events-none absolute start-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                id="identity-link-search"
                value={query}
                onChange={(e) => { setQuery(e.target.value); setTarget(null); }}
                placeholder={t('searchPlaceholder')}
                className={cn(groupedControl, 'h-8 ps-9 text-sm')}
                autoComplete="off"
              />
            </div>
            <div className="slim-scroll max-h-48 overflow-y-auto" role="listbox" aria-label={t('pickContact')}>
              {searching ? (
                <p className="flex min-h-11 items-center gap-2 px-4 py-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />{t('searching')}</p>
              ) : candidates.length === 0 ? (
                <p className="flex min-h-11 items-center px-4 py-2 text-xs text-muted-foreground">{query.trim().length < 2 ? t('typeToSearch') : t('noMatches')}</p>
              ) : (
                candidates.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="option"
                    aria-selected={target?.id === c.id}
                    onClick={() => setTarget(c)}
                    className={cn(
                      'relative flex min-h-11 w-full items-center gap-3 px-4 py-1.5 text-start text-sm outline-none not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-15 not-first:before:h-px not-first:before:bg-separator hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50',
                      target?.id === c.id && 'bg-muted',
                    )}
                  >
                    <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-medium', avatarTone(targetLabel(c)))}>
                      {initials(targetLabel(c))}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{targetLabel(c)}</span>
                      {c.name && c.phone ? <span className="block truncate text-xs text-muted-foreground">{c.phone}</span> : null}
                    </span>
                    {target?.id === c.id ? <Check aria-hidden className="size-4 shrink-0 text-primary" /> : null}
                  </button>
                ))
              )}
            </div>
          </GroupedList>
          <GroupedList>
            <GroupedListField stacked htmlFor="identity-link-note" label={t('note')}>
              <Textarea
                id="identity-link-note"
                value={note}
                maxLength={NOTE_MAX}
                onChange={(e) => setNote(e.target.value)}
                className={cn(groupedControl, '-mx-2 min-h-[60px] w-[calc(100%+1rem)] px-2 text-sm')}
              />
            </GroupedListField>
          </GroupedList>
          {identity && target ? (
            <p className="px-4 text-sm break-words" role="status">
              {t('confirmLink', { identity: identity.label, contact: targetLabel(target) })}
            </p>
          ) : null}
        </div>
        <DialogFooter className="m-0 border-t-0 bg-transparent">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>{t('cancel')}</Button>
          <Button onClick={confirm} disabled={!identity || !target || saving}>
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
