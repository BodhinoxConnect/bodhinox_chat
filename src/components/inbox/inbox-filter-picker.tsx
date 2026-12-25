'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Bookmark, Check, ListFilter, Loader2, Plus, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

export interface FilterOption {
  id: string;
  label: string;
  /** A small leading mark (a tag colour dot). */
  mark?: ReactNode;
  /** A sub-heading the option sits under inside its category. */
  section?: string;
  /** Muted text at the end of the row (a count). */
  hint?: string;
  /** The "any" choice that turns the category off; it does not count as a filter. */
  reset?: boolean;
  selected: boolean;
  onSelect: () => void;
}

export interface FilterCategory {
  id: string;
  label: string;
  icon: ReactNode;
  /** Several options can be on at once (tags); picking one keeps the picker open. */
  multi?: boolean;
  options: FilterOption[];
  /** Shown instead of the options while this category is picked and nothing is searched (dates, a small form). */
  panel?: ReactNode;
  /** The category's badge; without it, the number of selected options. */
  activeCount?: number;
}

/** Saving the filters in use: under a name typed here (`onSaveNamed`) or through the caller's own flow (`onSave`). */
export interface FilterSave {
  label: string;
  /** Opens the caller's own save flow (the segment builder). */
  onSave?: () => void;
  /** Saves under the typed name; resolves false when the server refused it. */
  onSaveNamed?: (name: string) => Promise<boolean>;
  placeholder?: string;
  maxLength?: number;
}

/**
 * "+ Filter": a two-pane picker (categories on the left, their options on the
 * right) with one search box across every option. Each option calls its own
 * handler, so the picker holds no filter state of its own. With `onClear` and
 * `save` a footer clears the filters in use or saves them (a view, a segment).
 */
export function InboxFilterPicker({ categories, activeCount, iconOnly = false, onClear, save = null, align = 'start', triggerClassName, label, doneLabel }: {
  categories: FilterCategory[];
  activeCount: number;
  /** A square icon button (the list header); the label stays its accessible name. */
  iconOnly?: boolean;
  onClear?: () => void;
  /** Offered only while the filters in use can be saved. */
  save?: FilterSave | null;
  align?: 'start' | 'end';
  /** Extra trigger classes (the inbox toolbar's square-cornered pills). */
  triggerClassName?: string;
  /** The trigger's words in place of "+ Filter" (a list page's one "Filters" button). */
  label?: string;
  /** A footer button that closes the picker (picking several tags keeps it open). */
  doneLabel?: string;
}) {
  const t = useTranslations('Inbox.conversationList');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  // The name box of a named save; null while closed.
  const [saveName, setSaveName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submitSave = async () => {
    const name = saveName?.trim();
    if (!name || saving || !save?.onSaveNamed) return;
    setSaving(true);
    const ok = await save.onSaveNamed(name).catch(() => false);
    setSaving(false);
    if (ok) {
      setSaveName(null);
      setOpen(false);
    }
  };
  const canClear = !!onClear && activeCount > 0;
  const category = categories.find((c) => c.id === picked) ?? categories[0];

  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      q
        ? categories.flatMap((c) =>
            c.options.filter((o) => o.label.toLowerCase().includes(q)).map((o) => ({ ...o, section: c.label, multi: c.multi }))
          )
        : null,
    [categories, q]
  );

  const choose = (option: FilterOption, multi?: boolean) => {
    option.onSelect();
    if (!multi) setOpen(false);
  };

  const list = matches ?? category?.options.map((o) => ({ ...o, multi: category.multi })) ?? [];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery('');
          setSaveName(null);
        }
      }}
    >
      <PopoverTrigger
        data-filter-picker
        aria-label={iconOnly ? t('addFilter') : undefined}
        title={iconOnly ? t('addFilter') : undefined}
        className={cn(
          iconOnly
            ? 'relative inline-flex size-8 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors duration-150'
            : 'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium whitespace-nowrap transition-colors duration-150',
          iconOnly
            ? activeCount > 0 ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            : activeCount > 0
              ? 'bg-primary/10 text-primary border-transparent'
              : 'border-border text-foreground hover:bg-muted',
          triggerClassName
        )}
      >
        {iconOnly || label ? <ListFilter className={iconOnly ? 'size-4' : 'size-3.5'} aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
        {!iconOnly && (label ?? t('addFilter'))}
        {activeCount > 0 && iconOnly && (
          <span className="bg-primary text-primary-foreground absolute -top-0.5 -end-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums">
            {activeCount}
          </span>
        )}
        {activeCount > 0 && !iconOnly && (
          <span className="bg-primary text-primary-foreground flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums">
            {activeCount}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} sideOffset={8} className="w-[min(30rem,calc(100vw-2rem))] gap-0 overflow-hidden rounded-2xl p-0" data-support-area="inbox.filters">
        {/* One borderless search across every option, as in the message search window. */}
        <div className="border-border flex h-12 items-center gap-2.5 border-b px-3.5">
          <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('filterSearch')}
            aria-label={t('filterSearch')}
            className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none! [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <div className="flex h-80">
          {!matches && (
            <ul className="bg-muted/40 border-border w-32 shrink-0 space-y-0.5 overflow-y-auto border-e p-1.5 slim-scroll sm:w-44">
              {categories.map((c) => {
                const on = c.id === category?.id;
                const count = c.activeCount ?? c.options.filter((o) => o.selected && !o.reset).length;
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      aria-pressed={on}
                      onClick={() => setPicked(c.id)}
                      className={cn(
                        'flex min-h-9 w-full py-1 items-center gap-2 rounded-lg px-2.5 text-start text-[13px] transition-colors duration-150',
                        on ? 'bg-card text-foreground font-semibold shadow-sm' : 'text-muted-foreground hover:bg-card/60 hover:text-foreground'
                      )}
                    >
                      <span className={cn('shrink-0 max-sm:hidden [&_svg]:size-4', on && 'text-primary')} aria-hidden>{c.icon}</span>
                      <span className="min-w-0 flex-1 break-words">{c.label}</span>
                      {count > 0 && (
                        <span className="bg-primary text-primary-foreground flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums">
                          {count}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {!matches && category?.panel ? (
            <div className="min-w-0 flex-1 overflow-y-auto p-3 slim-scroll">{category.panel}</div>
          ) : (
          <ul className="min-w-0 flex-1 space-y-0.5 overflow-y-auto p-1.5 slim-scroll">
            {list.length === 0 && <li className="text-muted-foreground px-3 py-6 text-center text-sm">{t('noFilterMatches')}</li>}
            {list.map((option, index) => (
              <li key={`${option.section ?? ''}-${option.id}`}>
                {option.section && option.section !== list[index - 1]?.section && (
                  <p className="text-muted-foreground px-2.5 pt-2 pb-1 text-[11px] font-medium">{option.section}</p>
                )}
                <button
                  type="button"
                  aria-pressed={option.selected}
                  onClick={() => choose(option, option.multi)}
                  className={cn(
                    'flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 py-1 text-start text-[13px] transition-colors duration-150',
                    option.selected ? 'bg-primary/10 text-primary font-medium' : 'text-foreground hover:bg-muted'
                  )}
                >
                  {option.mark}
                  <span className="min-w-0 flex-1 break-words">{option.label}</span>
                  {option.hint && <span className={cn('text-xs tabular-nums', option.selected ? 'text-primary' : 'text-muted-foreground')}>{option.hint}</span>}
                  <Check className={cn('size-4 shrink-0', !option.selected && 'invisible max-sm:hidden')} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          )}
        </div>
        {(canClear || save || doneLabel) && (
          <div className="border-border flex min-h-11 items-center gap-2 border-t px-2 py-1.5" data-filter-picker-footer>
            {saveName !== null && save?.onSaveNamed ? (
              <form
                className="flex min-w-0 flex-1 items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitSave();
                }}
              >
                <input
                  autoFocus
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  maxLength={save.maxLength}
                  placeholder={save.placeholder}
                  aria-label={save.label}
                  className="bg-muted text-foreground placeholder:text-muted-foreground focus-visible:ring-ring/40 h-8 min-w-0 flex-1 rounded-lg px-2.5 text-[13px] outline-none focus-visible:ring-2"
                />
                <button
                  type="submit"
                  disabled={!saveName.trim() || saving}
                  className="bg-primary text-primary-foreground inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-3 text-[13px] font-medium disabled:opacity-50"
                >
                  {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                  {t('saveView')}
                </button>
              </form>
            ) : (
              <>
                {canClear && (
                  <button
                    type="button"
                    onClick={onClear}
                    className="text-muted-foreground hover:text-foreground h-8 rounded-lg px-2 text-[13px] transition-colors duration-150"
                  >
                    {t('clearAll')}
                  </button>
                )}
                <span className="flex-1" />
                {save && (
                  <button
                    type="button"
                    data-filter-save
                    onClick={() => {
                      if (save.onSaveNamed) setSaveName('');
                      else {
                        setOpen(false);
                        save.onSave?.();
                      }
                    }}
                    className="text-primary hover:bg-primary/10 inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors duration-150"
                  >
                    <Bookmark className="size-3.5" aria-hidden />
                    {save.label}
                  </button>
                )}
                {doneLabel && (
                  <button
                    type="button"
                    data-filter-done
                    onClick={() => setOpen(false)}
                    className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-8 items-center rounded-lg px-3 text-[13px] font-medium transition-colors duration-150"
                  >
                    {doneLabel}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
