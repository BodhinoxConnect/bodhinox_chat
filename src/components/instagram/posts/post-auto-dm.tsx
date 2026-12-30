'use client';

// v3.3-e: the comment automation of a post. In the form: none, one that waits for a post, or a new one from the guided setup (an
// ordinary draft that somebody turns on). On the post: what became of it, and of the first comment.
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { CommentCatchupDialog } from '@/components/instagram/comment-catchup-dialog';
import { GuidedSetupSheet, type GuidedSetupRequest } from '@/components/instagram/guided-setup-sheet';
import { Button } from '@/components/ui/button';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { OptionSelect } from '@/components/ui/option-select';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { channelPath } from '@/lib/channels/routes';
import { readAutomations, type AutoDm, type PostView, type WaitingAutomation } from './post-api';
import { usePostTexts } from './post-texts';

const LINK = 'inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary hover:underline sm:min-h-6';
const keyOf = (flowId: string, code: string) => `${flowId} ${code}`;

/** In a new tab: the form it is opened from may hold unsaved text. */
function AutomationLink({ flowId }: { flowId: string }) {
  const t = useTranslations('InstagramPosts.autoDm');
  return <Link href={channelPath('instagram', 'flows', flowId)} target="_blank" className={LINK}>{t('open')}<ExternalLink className="size-3.5" aria-hidden /></Link>;
}

/** Drawn with the account as its key, so the choices are always those of the account on screen. */
export function AutoDmField({ accountId, postId, value, disabled, onChange }: {
  accountId: string;
  postId: string | null;
  value: AutoDm | null;
  disabled: boolean;
  onChange: (value: AutoDm | null) => void;
}) {
  const t = useTranslations('InstagramPosts.autoDm');
  const tSetup = useTranslations('Instagram.quickAutomations');
  const id = useId();
  const [automations, setAutomations] = useState<WaitingAutomation[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void readAutomations(accountId).then((answer) => {
      if (!live) return;
      setFailed(!answer.ok);
      if (answer.ok) setAutomations(answer.data.automations);
    });
    return () => { live = false; };
  }, [accountId, attempt]);
  const [setup, setSetup] = useState<GuidedSetupRequest | null>(null);
  const opened = useRef(0);

  const chosen = value?.flowId ? keyOf(value.flowId, value.code) : value ? 'gone' : '';
  const inList = automations?.find((one) => keyOf(one.flowId, one.code) === chosen);
  const live = inList?.live ?? value?.live;
  const choose = (next: string) => {
    const created = /^new:(.+)$/.exec(next)?.[1];
    if (created) return setSetup({ wizard: created, editId: null, n: ++opened.current });
    const one = automations?.find((a) => keyOf(a.flowId, a.code) === next);
    onChange(one ? { flowId: one.flowId, flowName: one.name, code: one.code, live: one.live, linked: false } : null);
  };
  const options = [
    { value: '', label: t('none') },
    ...(value?.flowId && !inList ? [{ value: chosen, label: value.flowName ?? t('title') }] : []),
    ...(automations ?? []).map((one) => {
      const taken = !!one.postId && one.postId !== postId;
      return { value: keyOf(one.flowId, one.code), label: taken ? `${one.name} (${t('taken')})` : one.name, disabled: taken, group: t('choose') };
    }),
    { value: 'new:comment_links', label: tSetup('commentLinks.title'), group: t('create') },
    { value: 'new:grow_followers', label: tSetup('growFollowers.title'), group: t('create') },
  ];

  return (
    <div data-testid="auto-dm" className="space-y-1.5">
      <FormRows>
        <FormRow label={t('title')} htmlFor={`${id}-flow`}>
          <OptionSelect fit id={`${id}-flow`} className="min-h-11 sm:min-h-8 sm:max-w-64" aria-describedby={`${id}-help`} placeholder={t('choose')} value={chosen} onValueChange={choose}
            disabled={disabled} options={options} />
        </FormRow>
      </FormRows>
      <p id={`${id}-help`} className="px-1 text-xs text-muted-foreground">{t('help')}</p>
      <div role="status" className="space-y-1 px-1 text-xs text-muted-foreground">
        {value && !value.flowId && <p>{t('deleted')}</p>}
        {value?.flowId && (
          <p className="flex flex-wrap items-center gap-x-3">
            {!live && <span className="text-amber-700 dark:text-amber-400">{t('off')}</span>}
            <AutomationLink flowId={value.flowId} />
          </p>
        )}
        {!value && automations?.length === 0 && <p>{t('empty')}</p>}
        {failed && (
          <p className="flex flex-wrap items-center gap-x-2">{t('loadFailed')}
            <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-7" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>{t('retry')}</Button>
          </p>
        )}
      </div>
      <GuidedSetupSheet request={setup} onClose={() => setSetup(null)}
        onCreatedForPost={(flow) => { onChange({ flowId: flow.id, flowName: flow.name, code: flow.code, live: false, linked: false }); setAttempt((n) => n + 1); }} />
    </div>
  );
}

/** What became of the auto DM and the first comment, on the post itself. */
export function PostExtras({ post }: { post: PostView }) {
  const t = useTranslations('InstagramPosts.autoDm');
  const tComment = useTranslations('InstagramPosts.firstComment');
  const tCatchup = useTranslations('Flows.catchup');
  const texts = usePostTexts();
  const catchup = useWorkspaceChannels().data?.commentCatchup === true;
  const [running, setRunning] = useState(false);
  const { autoDm: dm, firstComment: comment } = post;
  const published = post.status === 'published';
  // A post that did not go out leaves its automation as it is, so there is nothing to say about it.
  const over = post.status === 'cancelled' || post.status === 'failed';
  const card = 'space-y-1 rounded-2xl bg-muted/60 p-3';
  return (
    <>
      {dm && (
        <section data-testid="post-auto-dm" className={card}>
          <h3 className="font-medium">{t('title')}</h3>
          {dm.flowName && <p dir="auto" className="[overflow-wrap:anywhere]">{dm.flowName}</p>}
          {!dm.flowId ? (!over && <p className="text-muted-foreground">{t(published ? 'deletedAfter' : 'deleted')}</p>) : (
            <>
              {!over && published && !dm.linked ? <p className="text-muted-foreground">{t('notLinked')}</p>
                : !over && !dm.live ? <p className="text-amber-700 dark:text-amber-400">{t('off')}</p>
                : published && <p className="text-muted-foreground">{t('linked')}</p>}
              <p className="flex flex-wrap items-center gap-x-4">
                <AutomationLink flowId={dm.flowId} />
                {catchup && published && dm.linked && dm.live && <button type="button" className={LINK} onClick={() => setRunning(true)}>{tCatchup('menu')}</button>}
              </p>
              {running && <CommentCatchupDialog flowId={dm.flowId} triggers={[{ instagram_account_id: post.instagramAccountId }]} open onOpenChange={setRunning} />}
            </>
          )}
        </section>
      )}
      {comment && (
        <section data-testid="post-first-comment" className={card}>
          <h3 className="font-medium">{tComment('title')}</h3>
          <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.text}</p>
          {comment.status !== 'none' && (
            <p role="status" className="text-muted-foreground">
              {comment.status === 'failed' ? `${tComment('failed', { reason: texts.commentReason(comment.reasonCode ?? '') })} ${tComment('failedHelp')}` : tComment(comment.status)}
            </p>
          )}
          {comment.status === 'unknown' && <Link href="/settings?tab=needs-review" className={LINK}>{tComment('review')}</Link>}
        </section>
      )}
    </>
  );
}
