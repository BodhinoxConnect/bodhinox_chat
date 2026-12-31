'use client';

/**
 * Changes or deletes tags after a question (A07, 150). Deleting first shows the contacts of each tag and what uses it. The server works
 * tag by tag, so the answer names those that failed, and they can be tried again. While it works the window stays open and takes no
 * second click.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { TagBulkResult, TagUsage, TagUseKind } from '@/lib/contacts/tag-manage';
import { cn } from '@/lib/utils';

type Named = { id: string; name: string };
export interface TagBulkRequest { mode: 'change' | 'delete'; tags: Named[] }
interface Props {
  tags: Named[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onClose: () => void;
  /** Something may have changed: read the tags again. `failed` are those to keep ticked. */
  onChanged: (failed: string[]) => void;
}

export function TagBulkDialog({ request, focusAfter, onClose, onChanged }: Pick<Props, 'onClose' | 'onChanged'> & {
  request: TagBulkRequest | null;
  /** Where the keyboard goes on once the button that opened the window is gone. */
  focusAfter: RefObject<HTMLElement | null>;
}) {
  const [busy, setBusy] = useState(false);
  const changed = useRef(false);
  const deleting = request?.mode === 'delete';
  const Body = request?.mode === 'change' ? ChangeTags : DeleteTags;
  useEffect(() => { if (request) changed.current = false; }, [request]);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent data-support-area="contacts.tags.many" className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-md"
        // A question that deletes starts on Cancel, so Enter does nothing.
        initialFocus={deleting ? () => document.querySelector<HTMLElement>('[data-tag-bulk-cancel]') ?? true : undefined}
        finalFocus={() => (changed.current && focusAfter.current) || true}>
        {request && <Body tags={request.tags} busy={busy} setBusy={setBusy} onClose={onClose}
          onChanged={(failed) => { changed.current = true; onChanged(failed); }} />}
      </DialogContent>
    </Dialog>
  );
}

const COLOURS = [
  { name: 'red', value: '#ef4444' },
  { name: 'orange', value: '#f97316' },
  { name: 'amber', value: '#f59e0b' },
  { name: 'emerald', value: '#10b981' },
  { name: 'cyan', value: '#06b6d4' },
  { name: 'blue', value: '#3b82f6' },
  { name: 'violet', value: '#8b5cf6' },
  { name: 'pink', value: '#ec4899' },
] as const;
export const FIRST_TAG_COLOUR = COLOURS[3].value;

export function TagColours({ value, onChange, disabled }: { value: string | null; onChange: (colour: string) => void; disabled?: boolean }) {
  const t = useTranslations('Settings.tagsAndFields');
  return (
    <div className="flex flex-wrap gap-1.5">
      {COLOURS.map((colour) => (
        <button
          key={colour.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(colour.value)}
          aria-label={t('useColor', { color: t(`colors.${colour.name}`) })}
          aria-pressed={value === colour.value}
          className={cn('size-11 rounded-md transition-transform hover:scale-105 sm:size-8', value === colour.value && 'outline outline-2 outline-offset-2 outline-primary')}
          style={{ backgroundColor: colour.value }}
          title={t(`colors.${colour.name}`)}
        />
      ))}
    </div>
  );
}

/** Sends one bulk action. After a failure the window keeps the tags that are left, so the same button tries those again. */
function useTagBulk({ tags, busy, setBusy, onClose, onChanged }: Props, type: 'update' | 'delete') {
  const t = useTranslations('Settings.tagsAndFields');
  const [left, setLeft] = useState<Named[]>(tags);
  const [failed, setFailed] = useState(false);

  const refused = useCallback((failure: ApiFailure) => {
    // No answer, or the server broke off: some tags can be done already.
    const unsure = failure.status === 0 || failure.status >= 500;
    toast.error(failure.code === 'not_found' ? t('manage.gone') : unsure ? t('manage.unsure') : failure.status === 429 ? t('manage.tooFast')
      : t(type === 'delete' ? 'failedToDeleteTag' : 'failedToUpdateTag'));
    if (failure.code !== 'not_found' && !unsure) return;
    onChanged([]);
    onClose();
  }, [t, type, onChanged, onClose]);

  async function send(change: { color?: string; category?: string | null } = {}) {
    if (busy) return;
    setBusy(true);
    const r = await apiRequest<TagBulkResult>('/api/tags/bulk', { method: 'POST', body: { ids: left.map((tag) => tag.id), action: { type, ...change } } });
    setBusy(false);
    if (!r.ok) return refused(r);
    // One that somebody else deleted meanwhile is what a delete wanted.
    const rest = type === 'delete' ? r.data.failed.filter((one) => one.code !== 'not_found') : r.data.failed;
    const done = left.length - rest.length;
    if (done > 0) toast.success(t(type === 'delete' ? 'manage.deleted' : 'manage.changed', { count: done }));
    onChanged(rest.map((one) => one.id));
    if (rest.length === 0) return onClose();
    setLeft(rest);
    setFailed(true);
  }
  return { left, failed, send, refused };
}

/** What did not work, the progress line, and the two buttons. They stay the same buttons, so the keyboard keeps its place. */
function Answer({ busy, blocked, failed, left, label, destructive, failedText, onSend, onClose }: {
  busy: boolean; blocked?: boolean; failed: boolean; left: Named[]; label: string; destructive?: boolean; failedText: string; onSend: () => void; onClose: () => void;
}) {
  const t = useTranslations('Settings.tagsAndFields');
  const tError = useTranslations('ErrorPages');
  const tUi = useTranslations('UiPrimitives');
  return (
    <>
      {failed && (
        <div role="alert" data-tag-failed className="min-h-0 overflow-y-auto rounded-xl bg-destructive/10 px-3 py-2 text-[13px]">
          <p className="font-semibold text-foreground">{failedText}</p>
          <ul>{left.map((tag) => <li key={tag.id} className="[overflow-wrap:anywhere]"><Bdi>{tag.name}</Bdi></li>)}</ul>
        </div>
      )}
      <p role="status" className="text-[13px] text-muted-foreground empty:hidden">{busy ? t('manage.working') : null}</p>
      <DialogFooter>
        <Button variant="outline" data-tag-bulk-cancel disabled={busy} onClick={onClose}>{failed ? tUi('close') : t('cancel')}</Button>
        <Button variant={destructive ? 'destructive' : 'default'} disabled={busy || blocked} focusableWhenDisabled className="aria-disabled:opacity-50" onClick={onSend}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {failed ? tError('tryAgain') : label}
        </Button>
      </DialogFooter>
    </>
  );
}

function DeleteTags(props: Props) {
  const { tags, busy, onClose } = props;
  const t = useTranslations('Settings.tagsAndFields');
  const tError = useTranslations('ErrorPages');
  const { left, failed, send, refused } = useTagBulk(props, 'delete');
  const [usage, setUsage] = useState<TagUsage[] | null>(null);
  const [unread, setUnread] = useState(false);
  const ids = tags.map((tag) => tag.id).join(',');

  const read = useCallback(async (live: () => boolean) => {
    const r = await apiRequest<{ tags: TagUsage[] }>(`/api/tags/bulk?ids=${ids}`);
    if (!live()) return;
    if (r.ok) setUsage(r.data.tags);
    else if (r.code === 'not_found') refused(r);
    else setUnread(true);
  }, [ids, refused]);
  useEffect(() => {
    let live = true;
    void read(() => live);
    return () => { live = false; };
    // Read once, when the window opens: `refused` is a new function whenever the page behind it draws.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);

  return (
    <>
      <DialogHeader className="pe-8">
        <DialogTitle>{t('manage.deleteTitle', { count: left.length })}</DialogTitle>
        <DialogDescription>{t('manage.deleteDesc')}</DialogDescription>
      </DialogHeader>
      {failed ? null : usage ? (
        <>
          <TagUses usage={usage} />
          {usage.some((tag) => tag.used_by_total > 0) && <p className="text-[13px] text-muted-foreground">{t('manage.usedNote')}</p>}
        </>
      ) : unread ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="min-w-0 flex-1">{t('manage.usesFailed')}</span>
          <Button size="sm" variant="outline" onClick={() => { setUnread(false); void read(() => true); }}>{tError('tryAgain')}</Button>
        </div>
      ) : (
        <p role="status" className="flex items-center gap-2 py-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden />{t('manage.checking')}</p>
      )}
      <Answer busy={busy} blocked={!usage} failed={failed} left={left} destructive label={t('manage.delete', { count: left.length })}
        failedText={t('manage.notDeleted', { count: left.length })} onSend={() => void send()} onClose={onClose} />
    </>
  );
}

/** Each tag with its number of contacts and what names it: at most 20, then "+3 more". */
export function TagUses({ usage }: { usage: TagUsage[] }) {
  const t = useTranslations('Settings.tagsAndFields.manage');
  const tContacts = useTranslations('Contacts');
  const tKinds = useTranslations('AutomationList.kinds');
  const tMore = useTranslations('Workspaces');
  const kinds: Record<TagUseKind, string> = {
    segment: tContacts('page.segments.selectLabel'), flow: tKinds('flow'), automation: tKinds('rule'), sequence: tKinds('sequence'),
    inbox_rule: t('inboxRule'), routing_rule: t('routingRule'),
  };
  return (
    // tabIndex: a long list scrolls with the keyboard too.
    <ul tabIndex={0} aria-label={t('uses')} className="-mx-1 min-h-0 flex-1 divide-y divide-separator overflow-y-auto rounded-md px-1 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      {usage.map((tag) => (
        <li key={tag.id} data-tag-use className="py-2">
          <p className="flex items-baseline gap-3">
            <span className="min-w-0 flex-1 text-[15px] font-semibold text-foreground [overflow-wrap:anywhere]"><Bdi>{tag.name}</Bdi></span>
            <span className="shrink-0 text-muted-foreground tabular-nums">{tContacts('redesign.countLabel', { count: tag.contacts })}</span>
          </p>
          {tag.used_by.length === 0 ? <p className="text-muted-foreground">{t('notUsed')}</p> : (
            <ul>
              {tag.used_by.map((use): ReactNode => (
                <li key={`${use.kind}:${use.id}`} className="text-amber-700 [overflow-wrap:anywhere] dark:text-amber-400">{kinds[use.kind]}: <Bdi>{use.name}</Bdi></li>
              ))}
              {tag.used_by_total > tag.used_by.length && <li className="text-muted-foreground">{tMore('more', { count: tag.used_by_total - tag.used_by.length })}</li>}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function ChangeTags(props: Props) {
  const { busy, onClose } = props;
  const t = useTranslations('Settings.tagsAndFields');
  const { left, failed, send } = useTagBulk(props, 'update');
  const [colour, setColour] = useState<string | null>(null);
  const [withCategory, setWithCategory] = useState(false);
  const [category, setCategory] = useState('');
  const save = () => void send({ ...(colour ? { color: colour } : {}), ...(withCategory ? { category: category.trim() || null } : {}) });
  return (
    <form className="-m-4 flex min-h-0 flex-col gap-4 overflow-y-auto p-4" onSubmit={(event) => { event.preventDefault(); if (colour || withCategory) save(); }}>
      <DialogHeader className="pe-8">
        <DialogTitle>{t('manage.changeTitle', { count: left.length })}</DialogTitle>
        <DialogDescription>{t('manage.changeDesc')}</DialogDescription>
      </DialogHeader>
      <TagColours value={colour} disabled={busy} onChange={(value) => setColour(value === colour ? null : value)} />
      <div className="space-y-1.5">
        <label className="flex min-h-8 w-fit cursor-pointer items-center gap-2 pointer-coarse:min-h-11">
          <Checkbox checked={withCategory} disabled={busy} onCheckedChange={(on) => setWithCategory(on === true)} />
          {t('manage.changeCategory')}
        </label>
        {withCategory && (
          <>
            <Label htmlFor="tags-category" className="sr-only">{t('categoryLabel')}</Label>
            <Input id="tags-category" autoFocus value={category} maxLength={40} list="tag-categories" disabled={busy} aria-describedby="tags-category-hint"
              placeholder={t('categoryPlaceholder')} onChange={(event) => setCategory(event.target.value)} />
            <p id="tags-category-hint" className="text-xs text-muted-foreground">{t('manage.categoryEmpty')}</p>
          </>
        )}
      </div>
      <Answer busy={busy} blocked={!colour && !withCategory} failed={failed} left={left} label={t('save')}
        failedText={t('manage.notChanged', { count: left.length })} onSend={save} onClose={onClose} />
    </form>
  );
}
