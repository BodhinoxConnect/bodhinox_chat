'use client';

// "New post" and "Edit post" (v3.3-d; admins): the account, the kind, its files, the caption and when it is published, with the
// post on a phone beside it. Publishing is public, so "Publish now" asks once. One save runs at a time, and closing with changes
// asks first. A change names the version it saw: when somebody else (or the server) changed the post meanwhile, the typed text
// stays and the person chooses. An account that may not publish shows the way to Settings instead of the form.
import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { AtSign, Loader2, Unplug } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { useLeaveGuard } from '@/components/analytics/builder/editor-fields';
import { ClosedPart } from '@/components/auth/no-access';
import type { useInstagramAccountsState } from '@/components/instagram/use-instagram-accounts';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { DatePicker } from '@/components/ui/date-picker';
import { EmptyState } from '@/components/ui/empty-state';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useAreaAccess } from '@/hooks/use-area';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fetchWorkspaceTimeZone } from '@/lib/broadcasts/campaign-client';
import { channelSettingsPath } from '@/lib/channels/routes';
import { fromZonedInput, isoToZonedInput, timeZoneShortLabel, toZonedInput } from '@/lib/time/workspace-time';
import { cn } from '@/lib/utils';
import {
  captionCounts, changePost, contentProblem, createPost, isChangeable, POST_KINDS, POST_LIMITS, timeProblem, type PostBody, type PostKind, type PostView,
} from './post-api';
import { draftFiles, PostFilesField, usePostFiles } from './post-files';
import { PostPreview } from './post-preview';
import { RECONNECT_CODES, usePostTexts } from './post-texts';

export type SaveMode = PostBody['mode'];
const DAY_MS = 86_400_000;

export function PostSheet({ post, accounts, onClose, onSaved, onUnclear, onShow }: {
  /** Null for a new post. */
  post: PostView | null;
  accounts: ReturnType<typeof useInstagramAccountsState>;
  onClose: () => void;
  onSaved: (post: PostView, mode: SaveMode) => void;
  /** A new post got no answer: it may be in the list, so the list is read again. */
  onUnclear: () => void;
  /** Opens the post as it is now, when it can no longer be changed here. */
  onShow: (post: PostView) => void;
}) {
  const t = useTranslations('InstagramPosts.sheet');
  const texts = usePostTexts();
  const confirm = useConfirm();
  const locale = useLocale();
  const formId = useId();
  const customRole = !!useAuth().access;
  const channelsClosed = useAreaAccess().isClosed('channels');
  const { timeZone, loaded: zoneLoaded, setTimeZone } = useWorkspaceTime();

  const [base, setBase] = useState(post);
  const [chosenAccount, setChosenAccount] = useState(post?.instagramAccountId ?? null);
  const [kind, setKind] = useState<PostKind>(post?.kind ?? 'picture');
  const [caption, setCaption] = useState(post?.caption ?? '');
  const [shareToFeed, setShareToFeed] = useState(post?.shareToFeed ?? true);
  const [when, setWhen] = useState<'now' | 'schedule'>(post?.scheduledAt ? 'schedule' : 'now');
  // Null: not touched, so the stored moment is shown (in the workspace zone, which may still be loading) and sent as it is.
  const [picked, setPicked] = useState<string | null>(null);
  const upload = usePostFiles(draftFiles(post?.files ?? []), kind);
  const { files } = upload;
  const [saving, setSaving] = useState<SaveMode | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PostView | null>(null);
  const [locked, setLocked] = useState<PostView | null>(null);
  // Set at once, where the state above only follows with the next drawing: a double click makes one post.
  const running = useRef(false);

  const content = JSON.stringify([chosenAccount, kind, caption, shareToFeed, when, picked, files.map((file) => [file.key, file.altText])]);
  const [saved, setSaved] = useState(content);
  const dirty = content !== saved;
  useLeaveGuard(dirty);

  const usable = accounts.accounts.filter((account) => account.status !== 'disconnected' || account.id === base?.instagramAccountId);
  const account = usable.find((a) => a.id === chosenAccount) ?? usable.find((a) => a.publishAllowed) ?? usable[0];
  const at = picked ?? isoToZonedInput(base?.scheduledAt, timeZone);
  const counts = captionCounts(caption);
  const now = new Date();

  const close = async () => {
    if (running.current) return;
    if (dirty) {
      // Escape in the question also reaches this window: it is asked once.
      running.current = true;
      const sure = await confirm({ title: t('discardTitle'), body: t('discardBody'), confirmLabel: t('discard'), destructive: true });
      running.current = false;
      if (!sure) return;
    }
    onClose();
  };

  /** The moment to publish, or the code of what is wrong with it. */
  const moment = async (): Promise<{ at: string } | { code: string }> => {
    if (!at) return { code: 'time_missing' };
    let date = picked === null && base?.scheduledAt ? new Date(base.scheduledAt) : null;
    if (!date) {
      // The app shows India time when the zone could not be read, so a publishing time asks again. Another zone than the one
      // shown is corrected on screen first, not used unseen.
      const zone = await fetchWorkspaceTimeZone(customRole).catch(() => null);
      if (!zone) return { code: 'network' };
      if (zone !== timeZone) {
        setTimeZone(zone);
        return { code: 'zone_changed' };
      }
      date = fromZonedInput(at, zone);
    }
    if (!date) return { code: 'time_invalid' };
    const wrong = timeProblem(date, new Date());
    return wrong ? { code: wrong } : { at: date.toISOString() };
  };

  const save = async (mode: SaveMode) => {
    if (running.current || !account || locked) return;
    running.current = true;
    setSaving(mode);
    setProblem(null);
    try {
      const wrong = contentProblem({ kind, caption, files }, mode === 'draft');
      if (wrong) return setProblem(wrong);
      let scheduledAt: string | undefined;
      if (mode === 'schedule' || (mode === 'draft' && when === 'schedule' && at)) {
        const time = await moment();
        if ('code' in time) return setProblem(time.code);
        scheduledAt = time.at;
      }
      if (mode === 'now' && !(await confirm({ title: t('nowTitle', { account: account.label }), body: t('nowBody'), confirmLabel: t('now'), focusCancel: true }))) return;
      const body: PostBody = {
        instagram_account_id: account.id, kind,
        caption: kind !== 'story' && caption.trim() ? caption : null,
        share_to_feed: shareToFeed,
        files: files.flatMap((file) => (file.id ? [{ id: file.id, alt_text: file.mediaKind === 'picture' && kind !== 'story' && file.altText.trim() ? file.altText.trim() : null }] : [])),
        mode, ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
      };
      const answer = base ? await changePost(base, body) : await createPost(body);
      if (answer.ok) return onSaved(answer.data.post, mode);
      if (answer.code === 'version_changed' && answer.post) return void (isChangeable(answer.post) ? setConflict(answer.post) : setLocked(answer.post));
      if (answer.code === 'not_changeable' && answer.post) return setLocked(answer.post);
      if (answer.code === 'network' && !base) {
        onUnclear();
        return setProblem('maybe_saved');
      }
      setProblem(answer.code);
    } finally {
      running.current = false;
      setSaving(null);
    }
  };

  /** The other person's version is known now, and the next save goes over it. The time stays the one on screen. */
  const keepMine = () => {
    setPicked(at || null);
    setBase(conflict);
    setConflict(null);
  };
  const loadNew = (fresh: PostView) => {
    const next = { files: draftFiles(fresh.files), when: fresh.scheduledAt ? 'schedule' as const : 'now' as const };
    setBase(fresh);
    setChosenAccount(fresh.instagramAccountId);
    setKind(fresh.kind);
    setCaption(fresh.caption ?? '');
    setShareToFeed(fresh.shareToFeed);
    setWhen(next.when);
    setPicked(null);
    upload.setFiles(next.files);
    setSaved(JSON.stringify([fresh.instagramAccountId, fresh.kind, fresh.caption ?? '', fresh.shareToFeed, next.when, null, next.files.map((file) => [file.key, file.altText])]));
    setConflict(null);
    setProblem(null);
  };

  const form = account?.publishAllowed ? account : null;
  const blocked = !!saving || upload.uploading || !!conflict || !!locked;
  const counter = (key: 'characters' | 'hashtags' | 'mentions', max: number) => (
    <span className={cn('tabular-nums', counts[key] > max && 'font-medium text-destructive')}>{t(`counters.${key}`, { count: counts[key], max })}</span>
  );

  return (
    <Sheet open onOpenChange={(open) => { if (!open) void close(); }}>
      <SheetContent size="xl" className="gap-0" data-support-area="instagram.posts.edit" data-testid="post-sheet">
        <SheetHeader className="border-b border-border/50 pe-12"><SheetTitle>{base ? t('editTitle') : t('newTitle')}</SheetTitle></SheetHeader>
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4">
          {channelsClosed ? <ClosedPart />
            : accounts.state === 'loading' ? <PageLoading rows={4} />
            : accounts.state === 'failed' ? <InlineError message={t('accountsFailed')} onRetry={accounts.retry} />
            : !account ? <EmptyState icon={AtSign} title={t('noAccounts')} action={<Link href={channelSettingsPath('instagram')} className={buttonVariants({ className: 'min-h-11 sm:min-h-8' })}>{t('connect')}</Link>} />
            : (
              <div className="space-y-4">
                {(usable.length > 1 || !form) && (
                  <FormRows>
                    <FormRow label={t('account')} htmlFor={`${formId}-account`}>
                      <OptionSelect fit id={`${formId}-account`} value={account.id} onValueChange={setChosenAccount} disabled={!!saving}
                        options={usable.map((a) => ({ value: a.id, label: a.label }))} />
                    </FormRow>
                  </FormRows>
                )}
                {!form ? (
                  <div data-testid="reconnect">
                    <EmptyState icon={Unplug} title={t('reconnectTitle')} body={t('reconnectBody', { account: account.label })}
                      // With text typed, Settings opens beside this page, so nothing is lost.
                      action={<Link href={channelSettingsPath('instagram')} target={dirty ? '_blank' : undefined} className={buttonVariants({ className: 'min-h-11 sm:min-h-8' })}>{t('reconnect')}</Link>} />
                  </div>
                ) : (
                  <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_248px]">
                    <div className="min-w-0 space-y-4">
                      <SegmentedControl aria-label={t('kind')} value={kind} onValueChange={(next) => { setKind(next); setProblem(null); }}
                        options={POST_KINDS.map((value) => ({ value, label: t(`kinds.${value}`) }))} />
                      <PostFilesField kind={kind} files={files} problems={upload.problems} disabled={!!saving}
                        onAdd={(chosen) => void upload.add(chosen)} onPick={(media) => void upload.addFromLibrary(media)} onRemove={upload.remove}
                        onMove={upload.setFiles} onAltText={(key, altText) => upload.patch(key, { altText })} />
                      {kind === 'story' ? <p className="text-xs text-muted-foreground">{t('storyNote')}</p> : (
                        <div className="space-y-1.5">
                          <label htmlFor={`${formId}-caption`} className="block text-[13px] font-medium">{t('caption')}</label>
                          <Textarea id={`${formId}-caption`} dir="auto" rows={6} value={caption} disabled={!!saving} aria-describedby={`${formId}-counts`}
                            aria-invalid={counts.characters > POST_LIMITS.caption || counts.hashtags > POST_LIMITS.hashtags || counts.mentions > POST_LIMITS.mentions || undefined}
                            onChange={(event) => setCaption(event.target.value)} />
                          <p id={`${formId}-counts`} className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                            {counter('characters', POST_LIMITS.caption)}{counter('hashtags', POST_LIMITS.hashtags)}{counter('mentions', POST_LIMITS.mentions)}
                          </p>
                        </div>
                      )}
                      <FormRows>
                        {kind === 'reel' && (
                          <FormRow label={<span id={`${formId}-feed`}>{t('shareToFeed')}</span>} help={t('shareToFeedHelp')}>
                            <Switch aria-labelledby={`${formId}-feed`} checked={shareToFeed} disabled={!!saving} onCheckedChange={setShareToFeed} />
                          </FormRow>
                        )}
                        <FormRow label={t('when')}>
                          <SegmentedControl size="sm" aria-label={t('when')} value={when} onValueChange={(next) => { setWhen(next); setProblem(null); }}
                            options={[{ value: 'now', label: t('whenNow') }, { value: 'schedule', label: t('whenLater') }]} />
                        </FormRow>
                        {when === 'schedule' && (
                          <FormRow label={t('time')} htmlFor={`${formId}-time`} help={<span id={`${formId}-zone`}>{`${timeZone.replace(/_/g, ' ')} (${timeZoneShortLabel(timeZone, locale)})`}</span>}>
                            <DatePicker time id={`${formId}-time`} label={t('time')} variant="field" className="w-56 max-w-full" value={at} onChange={setPicked}
                              disabled={!!saving || !zoneLoaded} today={toZonedInput(now, timeZone).slice(0, 10)} min={toZonedInput(now, timeZone)}
                              max={toZonedInput(new Date(now.getTime() + POST_LIMITS.daysAhead * DAY_MS), timeZone)} aria-describedby={`${formId}-zone`} />
                          </FormRow>
                        )}
                      </FormRows>
                    </div>
                    <PostPreview kind={kind} username={account.username ?? account.label} caption={caption} files={files} />
                  </div>
                )}
              </div>
            )}
        </div>
        {form && !channelsClosed && (
          <SheetFooter className="gap-3 border-t border-border/50">
            {conflict && (
              <div role="alert" data-testid="post-conflict" className="space-y-2 rounded-xl bg-muted/60 p-3 text-sm">
                <p className="font-medium">{t('conflictTitle')}</p>
                <p className="text-muted-foreground">{t('conflictBody')}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={keepMine}>{t('conflictKeep')}</Button>
                  <Button type="button" variant="ghost" onClick={() => loadNew(conflict)}>{t('conflictLoad')}</Button>
                </div>
              </div>
            )}
            {locked && (
              <div role="alert" data-testid="post-locked" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
                <span className="min-w-0 flex-1">{texts.error('not_changeable')}</span>
                <Button type="button" variant="outline" onClick={() => onShow(locked)}>{t('showPost')}</Button>
              </div>
            )}
            {problem && (
              <p role="alert" data-testid="post-problem" className="text-sm text-destructive">
                {texts.error(problem)}
                {RECONNECT_CODES.includes(problem) && <>{' '}<Link href={channelSettingsPath('instagram')} target="_blank" className="font-medium underline underline-offset-2">{t('reconnect')}</Link></>}
              </p>
            )}
            {upload.uploading && <p role="status" className="text-sm text-muted-foreground">{t('waitForFiles')}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={blocked} onClick={() => void save('draft')}>
                {saving === 'draft' && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('draft')}
              </Button>
              <Button type="button" className="min-h-11 sm:min-h-9" disabled={blocked} onClick={() => void save(when)}>
                {(saving === 'now' || saving === 'schedule') && <Loader2 className="size-4 animate-spin" aria-hidden />}{when === 'now' ? t('now') : t('schedule')}
              </Button>
            </div>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
