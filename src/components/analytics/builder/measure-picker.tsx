'use client';

/** The figures of one chart: the chosen ones as rows, and a searchable list of every figure under its source. */

import { useId, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { Check, X } from 'lucide-react';

import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAreaAccess } from '@/hooks/use-area';
import { useAuth } from '@/hooks/use-auth';
import { groupsFor, MAX_MEASURES, MEASURE_IDS, MEASURES, SOURCES, type MeasureId, type SourceId } from '@/lib/analytics/explore/catalogue';
import { atLeast } from '@/lib/auth/member-access';
import { cn } from '@/lib/utils';
import { useExploreWords } from './words';

/** Why a figure cannot join the chosen ones; null = it can. */
export function clash(id: MeasureId, chosen: readonly MeasureId[]): 'full' | 'nothingShared' | null {
  if (chosen.includes(id)) return null;
  if (chosen.length >= MAX_MEASURES) return 'full';
  return chosen.length && !groupsFor([...chosen, id]).length ? 'nothingShared' : null;
}

/** The figures whose name or source holds the typed text, under their source. */
export function findMeasures(text: string, name: (id: MeasureId) => string, source: (id: SourceId) => string): { source: SourceId; ids: MeasureId[] }[] {
  const wanted = text.trim().toLowerCase();
  return (Object.keys(SOURCES) as SourceId[]).map((s) => ({
    source: s,
    ids: MEASURE_IDS.filter((id) => MEASURES[id].source === s && `${name(id)} ${source(s)}`.toLowerCase().includes(wanted)),
  })).filter((g) => g.ids.length);
}

export function MeasurePicker({ chosen, colorOf, startOpen, searchRef, onChange }: {
  chosen: MeasureId[];
  /** The colour the preview draws a figure in, once it is drawn. */
  colorOf: (id: MeasureId) => string | undefined;
  startOpen: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  onChange: (measures: MeasureId[]) => void;
}) {
  const t = useTranslations('Analytics.builder.editor.figures');
  const words = useExploreWords();
  const [open, setOpen] = useState(startOpen);
  // The dialog places the focus when it opens; after that, a list that opens takes it.
  const [opened, setOpened] = useState(false);
  const show = () => { setOpened(true); setOpen(true); };
  const remove = (id: MeasureId) => {
    onChange(chosen.filter((m) => m !== id));
    // The pressed button goes away with its row, so the search takes the focus.
    show();
    searchRef.current?.focus();
  };
  const listed = open || !chosen.length;
  return (
    <div className="space-y-2.5">
      {chosen.length > 0 && (
        <ul aria-label={t('chosen')} className={cn(GROUP_SURFACE, 'overflow-hidden')}>
          {chosen.map((id) => (
            <li key={id} className={cn(ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 ps-4 pe-2')}>
              <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-muted-foreground/40" style={{ background: colorOf(id) }} />
              <span className="min-w-0 flex-1 py-1.5 text-body [overflow-wrap:anywhere]">
                {words.measure(id)}
                <span className="block text-footnote text-muted-foreground">{words.source(MEASURES[id].source)}</span>
              </span>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t('remove', { figure: words.measure(id) })} onClick={() => remove(id)}><X /></Button>
            </li>
          ))}
        </ul>
      )}
      {listed && <FigureList chosen={chosen} focus={opened} searchRef={searchRef} onChange={onChange} />}
      {chosen.length > 0 && (
        <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => (open ? setOpen(false) : show())}>
          {open ? t('done') : t('add')}
        </Button>
      )}
    </div>
  );
}

/** The search keeps the focus: the arrow keys walk the list, Enter picks. */
function FigureList({ chosen, focus, searchRef, onChange }: {
  chosen: MeasureId[]; focus: boolean; searchRef: RefObject<HTMLInputElement | null>; onChange: (measures: MeasureId[]) => void;
}) {
  const t = useTranslations('Analytics.builder.editor.figures');
  const words = useExploreWords();
  const { accountRole } = useAuth();
  const { roleFor } = useAreaAccess();
  const id = useId();
  const [text, setText] = useState('');
  const [active, setActive] = useState<MeasureId | null>(null);
  const groups = findMeasures(text, words.measure, words.source);
  const flat = groups.flatMap((g) => g.ids);
  const at = active ? flat.indexOf(active) : -1;
  const noAccess = (source: SourceId) => {
    const { area, minRole } = SOURCES[source];
    return !!accountRole && !atLeast(area ? roleFor(area) : accountRole, minRole);
  };
  const blocked = (m: MeasureId) => !chosen.includes(m) && (noAccess(MEASURES[m].source) || !!clash(m, chosen));

  const toggle = (m: MeasureId) => {
    if (!blocked(m)) onChange(chosen.includes(m) ? chosen.filter((x) => x !== m) : [...chosen, m]);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (at >= 0) toggle(flat[at]);
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step || !flat.length) return;
    event.preventDefault();
    const next = flat[at < 0 ? (step > 0 ? 0 : flat.length - 1) : (at + step + flat.length) % flat.length];
    setActive(next);
    document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <div className="space-y-2">
      <Input ref={searchRef} type="text" role="combobox" autoComplete="off" autoFocus={focus} aria-label={t('search')} placeholder={t('search')}
        aria-expanded aria-autocomplete="list" aria-controls={`${id}-list`} aria-activedescendant={at >= 0 ? `${id}-${flat[at]}` : undefined}
        value={text} onChange={(e) => { setText(e.target.value); setActive(null); }} onKeyDown={onKeyDown} />
      {chosen.length >= MAX_MEASURES && <p role="status" className="px-1 text-footnote text-muted-foreground">{t('full', { count: MAX_MEASURES })}</p>}
      {!flat.length && <p role="status" className="px-1 py-3 text-sm text-muted-foreground">{t('none')}</p>}
      <div id={`${id}-list`} role="listbox" aria-multiselectable aria-label={t('list')} hidden={!flat.length}
        className={cn(GROUP_SURFACE, 'slim-scroll max-h-64 overflow-y-auto overscroll-contain py-1')}>
        {groups.map(({ source, ids }) => (
          <div key={source} role="group" aria-labelledby={`${id}-${source}`}>
            <p id={`${id}-${source}`} className="px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground">
              {noAccess(source) ? t('noAccess', { source: words.source(source) }) : words.source(source)}
            </p>
            {ids.map((m) => {
              const on = chosen.includes(m);
              const off = blocked(m);
              return (
                <div key={m} id={`${id}-${m}`} role="option" aria-selected={on} aria-disabled={off || undefined}
                  onMouseDown={(e) => e.preventDefault()} onClick={() => { setActive(m); toggle(m); }}
                  className={cn('flex min-h-9 items-center gap-3 px-4 py-1.5 text-sm pointer-coarse:min-h-11',
                    off ? 'text-muted-foreground' : 'cursor-pointer hover:bg-muted/60', m === active && 'bg-muted')}>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {words.measure(m)}
                    {clash(m, chosen) === 'nothingShared' && <span className="block text-xs">{t('nothingShared', { figure: words.measure(chosen[0]) })}</span>}
                  </span>
                  {on && <Check aria-hidden className="size-4 shrink-0 text-primary" />}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
