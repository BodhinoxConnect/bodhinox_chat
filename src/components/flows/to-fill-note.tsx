'use client';

/**
 * A06 (127): "Still to fill in", above the settings of a step, a trigger or the flow, for what a flow file could not bring over. A line goes when
 * its field gets a value below, or with "Leave it as it is", which says first what an empty field means. The flow cannot go live before.
 * Shown whatever FLOW_FILES_ENABLED says: a loaded draft keeps its marks. ToFillBar over the editor counts them all.
 */
import { useEffect, useRef, useState } from 'react';
import { FileInput } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import type { IssueReveal } from './go-live';
import { useFlowEditor } from './flow-editor-state';
import { fillItems, issueField, leaveAsIs, type FillItem, type FillPlace } from './to-fill-ui';

/** The jumps that already moved the focus, so opening a panel again later does not. */
const followed = new WeakSet<IssueReveal>();

export function ToFillNote({ place, disabled = false }: { place: FillPlace; disabled?: boolean }) {
  const { state, setState, issues, reveal, channelScope } = useFlowEditor();
  const t = useTranslations('Flows.file.fill');
  const tKind = useTranslations('Flows.file.kinds');
  const box = useRef<HTMLDivElement>(null);
  const [said, setSaid] = useState('');
  const leaving = useRef(false);
  const items = fillItems(state, place, channelScope !== 'instagram' && channelScope !== 'webchat');
  const step = typeof place === 'object' && 'step' in place ? place.step : undefined;
  const here = items.some((item) => reveal?.field === issueField(place, item.path) && reveal.key === step);

  // "Show next" and Set live bring the keyboard here too.
  useEffect(() => {
    if (!reveal || !here || followed.has(reveal)) return;
    followed.add(reveal);
    box.current?.focus();
  }, [reveal, here]);
  // The button that was pressed is gone: on to the next one, else the note itself.
  useEffect(() => {
    if (!leaving.current) return;
    leaving.current = false;
    (box.current?.querySelector<HTMLElement>('button') ?? box.current)?.focus();
  }, [items.length]);

  if (!items.length && !said) return null;
  const nameOf = (item: FillItem) => (item.entry === null ? tKind(item.kind) : t(typeof item.entry === 'number' ? 'entry' : 'entryNamed', { what: tKind(item.kind), entry: item.entry }));
  // The flow would be refused all the same (a tag step without a tag): then there is nothing to leave.
  const required = (item: FillItem) => issues.some((i) => i.severity === 'error' && i.code !== 'toFill' && i.node_key === step && i.field === issueField(place, item.path));
  const leave = (item: FillItem) => {
    leaving.current = true;
    setSaid(t('left', { what: nameOf(item) }));
    setState((s) => leaveAsIs(s, place, item.path), { key: null });
  };
  return (
    <div ref={box} tabIndex={-1} role="group" aria-label={t('title')} data-testid="to-fill" data-support-area="automation.flow-builder.to-fill"
      className="rounded-xl bg-amber-500/[0.09] p-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-primary">
      <p role="status" className={items.length ? 'sr-only' : 'text-muted-foreground'}>{said}</p>
      {items.length > 0 && (
        <>
          <p className="text-foreground flex items-center gap-2 font-semibold"><FileInput className="size-4 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden />{t('title')}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">{t('intro')}</p>
          <ul className="divide-border/70 mt-1 divide-y">
            {items.map((item) => (
              <li key={item.path} data-to-fill={item.path} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2 last:pb-0">
                <div className="min-w-40 flex-1">
                  <p className="text-foreground font-medium break-words"><bdi>{nameOf(item)}</bdi></p>
                  <p className="text-muted-foreground text-xs">{required(item) ? t('required') : t(`empty.${item.empty}`)}</p>
                </div>
                {!required(item) && (
                  <Button type="button" variant="outline" size="sm" disabled={disabled} aria-label={t('leaveNamed', { what: nameOf(item) })} onClick={() => leave(item)}>{t('leave')}</Button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Over both views of the editor, while a loaded draft has something open. */
export function ToFillBar() {
  const { issues, revealNextIssue } = useFlowEditor();
  const t = useTranslations('Flows.file.fill');
  const count = issues.filter((issue) => issue.code === 'toFill').length;
  if (!count) return null;
  return (
    <div role="status" data-testid="to-fill-bar" data-support-area="automation.flow-builder.to-fill"
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border bg-amber-500/[0.09] px-4 py-1.5 text-[13px] text-foreground">
      <span className="flex min-w-0 items-center gap-2"><FileInput className="size-4 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden />{t('bar', { count })}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => revealNextIssue((issue) => issue.code === 'toFill')}>{t('next')}</Button>
    </div>
  );
}
