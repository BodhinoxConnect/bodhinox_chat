'use client';

/** The member's private saved views of the Tickets page (v2.2-e): pick one, save the current filters, rename or delete. */
import { useEffect, useState, type FormEvent } from 'react';
import { Bookmark, BookmarkPlus, Check, ChevronDown, Settings2, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { filtersToQuery, parseTicketFilters, type TicketFilters } from '@/lib/customer-tickets/filters';
import { MAX_TICKET_VIEWS, type TicketViewDto } from '@/lib/customer-tickets/types';
import { cn } from '@/lib/utils';

const MAX_VIEW_NAME = 80;
/** Filters as a view would hold them, so the search text never counts. */
const keyOf = (filters: TicketFilters) => filtersToQuery(parseTicketFilters(filters, { saved: true })).toString();

export function TicketViewsMenu({ current, onApply }: { current: TicketFilters; onApply: (filters: TicketFilters) => void }) {
  const t = useTranslations('CustomerTickets');
  const [views, setViews] = useState<TicketViewDto[]>([]);
  const [managing, setManaging] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void apiRequest<{ views?: TicketViewDto[] }>('/api/tickets/views').then((r) => { if (live && r.ok) setViews(r.data.views ?? []); });
    return () => { live = false; };
  }, []);

  const key = keyOf(current);
  const active = key ? views.find((view) => keyOf(view.filters) === key) : undefined;
  const canSave = key !== '' && !active;
  const refused = (failure: ApiFailure) => toast.error(failure.code === 'limit' ? t('views.limit', { max: MAX_TICKET_VIEWS }) : t('views.failed'));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    const r = await apiRequest<{ view: TicketViewDto }>('/api/tickets/views', { method: 'POST', body: { name: name.trim(), filters: current } });
    setBusy(false);
    if (!r.ok) return refused(r);
    setViews((all) => [...all, r.data.view]);
    setName('');
    setManaging(false);
  }

  async function rename(view: TicketViewDto, next: string) {
    if (!next.trim() || next.trim() === view.name) return;
    const r = await apiRequest<{ view: TicketViewDto }>(`/api/tickets/views/${view.id}`, { method: 'PATCH', body: { name: next.trim() } });
    if (!r.ok) return refused(r);
    setViews((all) => all.map((one) => (one.id === view.id ? r.data.view : one)));
  }

  async function remove(view: TicketViewDto) {
    const r = await apiRequest(`/api/tickets/views/${view.id}`, { method: 'DELETE' });
    // 404: already gone.
    if (!r.ok && r.status !== 404) return refused(r);
    setViews((all) => all.filter((one) => one.id !== view.id));
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button type="button" size="sm" variant="outline" className={cn('max-w-48', active && 'text-primary')} />}>
          <Bookmark className="size-3.5" aria-hidden /><span className="truncate">{active ? active.name : t('views.title')}</span>
          <ChevronDown className="size-3.5 opacity-60" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          {views.length === 0 ? <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('views.empty')}</p> : views.map((view) => (
            <DropdownMenuItem key={view.id} onClick={() => onApply(view.filters)}>
              <span className="min-w-0 flex-1 truncate">{view.name}</span>
              {active?.id === view.id && <Check className="size-4 text-primary" aria-hidden />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!canSave} onClick={() => setManaging(true)}><BookmarkPlus className="size-4" aria-hidden />{t('views.save')}</DropdownMenuItem>
          {views.length > 0 && <DropdownMenuItem onClick={() => setManaging(true)}><Settings2 className="size-4" aria-hidden />{t('views.manage')}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={managing} onOpenChange={setManaging}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('views.title')}</DialogTitle>
            <DialogDescription>{t('views.private')}</DialogDescription>
          </DialogHeader>
          {canSave && (
            <form className="flex items-center gap-2" onSubmit={(event) => void save(event)}>
              <Input value={name} maxLength={MAX_VIEW_NAME} autoFocus aria-label={t('views.name')} placeholder={t('views.name')}
                onChange={(event) => setName(event.target.value)} />
              <Button type="submit" disabled={busy || !name.trim()}>{t('form.save')}</Button>
            </form>
          )}
          {views.length > 0 && (
            <ul className="max-h-[40vh] space-y-1.5 overflow-y-auto">
              {views.map((view) => (
                <li key={view.id} className="flex items-center gap-2">
                  <Input key={view.name} defaultValue={view.name} maxLength={MAX_VIEW_NAME} aria-label={t('views.rename', { name: view.name })}
                    onBlur={(event) => void rename(view, event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
                  <Button type="button" variant="ghost" size="icon" aria-label={t('views.delete', { name: view.name })} onClick={() => void remove(view)}>
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
