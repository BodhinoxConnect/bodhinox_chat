'use client';

// A03 (216): "Arrange inbox". Switches for the menu sections, Up and Down for the side panel's cards, and what the inbox
// opens on. Nothing changes before Save. Works with the keyboard only.
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Keyboard, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cardOrder, LAYOUT_SECTIONS, type InboxLayout, type LayoutCard, type LayoutSection } from '@/lib/inbox/inbox-layout';
import type { SavedFilter } from '@/lib/inbox/saved-filters';
import { cn } from '@/lib/utils';
import type { InboxLayoutState } from './use-inbox-layout';

type Arranged = Pick<InboxLayout, 'hidden_sections' | 'card_order' | 'start' | 'start_view_id'>;
const STANDARD: Arranged = { hidden_sections: [], card_order: [], start: 'default', start_view_id: null };
const VIEW = 'view:';

/** The cards with one moved a place up (-1) or down (1); the same list at either end. */
export function moveCard(cards: readonly LayoutCard[], card: LayoutCard, by: -1 | 1): LayoutCard[] {
  const next = [...cards];
  const from = next.indexOf(card);
  const to = from + by;
  if (from >= 0 && to >= 0 && to < next.length) [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function ArrangeInboxDialog({ open, onOpenChange, layout, views, onShortcuts }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  layout: InboxLayoutState;
  /** Every saved view the member has. */
  views: readonly SavedFilter[];
  /** 205: the window of the keyboard shortcuts, for screens without the folder rail and its button. */
  onShortcuts?: () => void;
}) {
  const t = useTranslations('FindTools.arrange');
  const { refresh } = layout;
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-arrange-inbox className="flex max-h-[85dvh]! flex-col gap-4 overflow-hidden! sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        {/* Mounted with the window, so each opening starts from what is saved. */}
        <ArrangeForm
          layout={layout}
          views={views}
          onClose={() => onOpenChange(false)}
          onShortcuts={onShortcuts && (() => {
            onOpenChange(false);
            onShortcuts();
          })}
        />
      </DialogContent>
    </Dialog>
  );
}

function ArrangeForm({ layout, views, onClose, onShortcuts }: { layout: InboxLayoutState; views: readonly SavedFilter[]; onClose: () => void; onShortcuts?: () => void }) {
  const t = useTranslations('FindTools.arrange');
  const tFind = useTranslations('FindTools');
  const tList = useTranslations('Inbox.conversationList');
  const tPanel = useTranslations('Inbox.sidebar');
  const tAll = useTranslations();
  // The names the menu and the panel use themselves.
  const sectionName: Record<LayoutSection, string> = {
    labels: tAll('Inbox.folders.labels'), tags: tList('tags'), views: tList('views'), team: tList('team'),
  };
  const cardName: Record<LayoutCard, string> = {
    tags: tPanel('tags'), details: tPanel('details'), notes: tPanel('notes'), tasks: tPanel('tasks'), tickets: tFind('search.tickets'),
    shop: tAll('Contacts.segments.fieldGroups.shop'), crm: tAll('Settings.integrationHealth.kinds.crm'),
    appointments: tAll('Sidebar.appointments'), flow_answers: tPanel('flowAnswers'),
  };
  const [changed, setChanged] = useState<Partial<Arranged>>({});
  const [moved, setMoved] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const now: Arranged = { ...STANDARD, ...layout.layout, ...changed };
  const change = (next: Partial<Arranged>) => setChanged((prev) => ({ ...prev, ...next }));
  const cards = cardOrder({ ...now, shortcuts: false });

  const move = (card: LayoutCard, by: -1 | 1) => {
    const next = moveCard(cards, card, by);
    change({ card_order: next });
    setMoved(t('moved', { card: cardName[card], place: String(next.indexOf(card) + 1), total: String(next.length) }));
  };
  const save = async () => {
    setBusy(true);
    setFailed(false);
    const saved = Object.keys(changed).length === 0 || await layout.save(changed);
    setBusy(false);
    if (saved) onClose();
    else setFailed(true);
  };
  const known = now.start !== 'view' || views.some((view) => view.id === now.start_view_id);
  const start = now.start !== 'view' ? now.start : known ? `${VIEW}${now.start_view_id}` : 'default';
  const teamDefault = views.find((view) => view.is_default);
  const heading = 'text-muted-foreground mb-1.5 text-xs font-semibold';
  const list = 'border-border divide-border divide-y overflow-hidden rounded-xl border';

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="slim-scroll -mx-1 min-h-0 flex-1 space-y-5 overflow-y-auto px-1 pb-1">
        <div>
          <p id="arrange-start" className={heading}>{t('opensOn')}</p>
          <Select
            value={start}
            onValueChange={(value) => {
              const picked = String(value);
              change(picked.startsWith(VIEW)
                ? { start: 'view', start_view_id: picked.slice(VIEW.length) }
                : { start: picked as InboxLayout['start'], start_view_id: null });
            }}
          >
            <SelectTrigger aria-labelledby="arrange-start" data-arrange-start className="w-full pointer-coarse:h-11"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="default">{teamDefault ? `${tFind('views.default')}: ${teamDefault.name}` : tFind('views.default')}</SelectItem>
              <SelectItem value="all">{tList('statusAll')}</SelectItem>
              <SelectItem value="mine">{tList('assignedToMe')}</SelectItem>
              {views.map((view) => <SelectItem key={view.id} value={`${VIEW}${view.id}`}>{view.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <p className="text-muted-foreground mt-1.5 text-xs leading-4">{t('opensOnHint')}</p>
        </div>
        <fieldset>
          <legend className={heading}>{t('sections')}</legend>
          <ul className={list}>
            {LAYOUT_SECTIONS.map((section) => (
              <li key={section} className="flex min-h-11 items-center gap-3 px-3">
                <span id={`arrange-section-${section}`} className="min-w-0 flex-1 text-sm">{sectionName[section]}</span>
                <Switch
                  aria-labelledby={`arrange-section-${section}`}
                  data-arrange-section={section}
                  checked={!now.hidden_sections.includes(section)}
                  onCheckedChange={(shown) => change({
                    hidden_sections: shown ? now.hidden_sections.filter((one) => one !== section) : [...now.hidden_sections, section],
                  })}
                />
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground mt-1.5 text-xs leading-4">{t('sectionsHint')}</p>
        </fieldset>
        <fieldset>
          <legend className={heading}>{t('cardsTitle')}</legend>
          <ol className={list}>
            {cards.map((card, index) => (
              <li key={card} data-arrange-card={card} className="flex min-h-11 items-center gap-1 ps-3 pe-1.5">
                <span className="min-w-0 flex-1 text-sm">{cardName[card]}</span>
                {([-1, 1] as const).map((by) => {
                  // At the end it keeps the focus and does nothing, so the keyboard is never thrown out of the list.
                  const atEnd = by < 0 ? index === 0 : index === cards.length - 1;
                  const Icon = by < 0 ? ArrowUp : ArrowDown;
                  return (
                    <button
                      key={by}
                      type="button"
                      aria-label={t(by < 0 ? 'moveUp' : 'moveDown', { card: cardName[card] })}
                      aria-disabled={atEnd}
                      onClick={() => !atEnd && move(card, by)}
                      className={cn(
                        'text-muted-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11',
                        atEnd ? 'cursor-default opacity-30' : 'hover:bg-muted hover:text-foreground'
                      )}
                    >
                      <Icon className="size-4" aria-hidden />
                    </button>
                  );
                })}
              </li>
            ))}
          </ol>
          <p className="sr-only" role="status">{moved}</p>
        </fieldset>
        {/* Not with changes that are not saved yet: they would be lost. A phone has no keys. */}
        {onShortcuts && Object.keys(changed).length === 0 && (
          <Button type="button" variant="outline" onClick={onShortcuts} data-shortcuts-open className="w-full max-lg:hidden xl:hidden">
            <Keyboard className="size-4" aria-hidden />
            {tFind('shortcuts.title')}
          </Button>
        )}
      </div>
      {failed && <p role="alert" className="text-destructive text-sm">{t('failed')}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" className="sm:me-auto" onClick={() => change(STANDARD)}>{t('reset')}</Button>
        <Button type="button" variant="outline" onClick={onClose}>{tPanel('cancel')}</Button>
        <Button type="submit" disabled={busy} data-arrange-save>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {tPanel('save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
