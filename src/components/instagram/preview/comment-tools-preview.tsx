'use client';

// P4 UI preview (System B): Instagram › Comments › Tools, part 1. Nothing here is saved or sent yet.
// - Run an automation on old comments: pick a post and a range, see how many comments would get the DM.
//   System A wires a backfill job (queued before it is acknowledged) that reads the post's comments from
//   Meta, skips people already messaged and sends through the normal private-reply path and its guards.
// - Hide or delete comments, with "Auto-hide spam": System A wires Meta's hide/delete comment calls
//   (admins, CSRF-checked) and an auto-hide worker that reuses the AI comment intent "spam".
// - Comment DMs on an ad or boosted post: System A lists the account's ads (Marketing API) and stores
//   the chosen ad's media id on the comment flow's post scope.
// - Auto DM ready before a post goes live: System A reads scheduled posts (or a "next post" placeholder)
//   and switches the attached comment flow on when Meta reports the media as published.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarClock, EyeOff, History, ImageIcon, Megaphone, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { PillChoice, PreviewCard, ToggleRow } from '@/components/preview/preview-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

const FIELD = 'h-9 w-full rounded-xl bg-muted px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring';

// P4 UI preview: sample posts and the number of old comments each would reach per range.
const SAMPLE_POSTS = [
  { id: 'p1', caption: 'Diwali sale is live! Comment SALE for the link', counts: { '7d': 42, '30d': 186, '90d': 412 } },
  { id: 'p2', caption: 'New arrivals: linen shirts in 6 colours', counts: { '7d': 12, '30d': 64, '90d': 97 } },
  { id: 'p3', caption: 'Behind the scenes at our studio', counts: { '7d': 3, '30d': 21, '90d': 58 } },
] as const;
type Range = '7d' | '30d' | '90d';

/** Feature 1: run an automation again on a post's older comments. */
function OldCommentsCard() {
  const t = useTranslations('P4Preview.instagram');
  const [post, setPost] = useState<string>(SAMPLE_POSTS[0].id);
  const [range, setRange] = useState<Range>('30d');
  const chosen = SAMPLE_POSTS.find((p) => p.id === post) ?? SAMPLE_POSTS[0];
  const count = chosen.counts[range];
  // P4 UI preview: a sample share of people who were already messaged and would be skipped.
  const skipped = Math.round(count * 0.15);
  return (
    <PreviewCard icon={History} title={t('oldComments.title')} hint={t('oldComments.hint')}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block min-w-0 space-y-1.5">
          <span className="text-sm font-medium text-foreground">{t('oldComments.post')}</span>
          <select value={post} onChange={(e) => setPost(e.target.value)} className={FIELD}>
            {SAMPLE_POSTS.map((p) => <option key={p.id} value={p.id}>{p.caption}</option>)}
          </select>
        </label>
        <div className="min-w-0 space-y-1.5">
          <span className="block text-sm font-medium text-foreground">{t('oldComments.range')}</span>
          <PillChoice label={t('oldComments.range')} value={range} onChange={setRange}
            options={[{ value: '7d', label: t('oldComments.last7') }, { value: '30d', label: t('oldComments.last30') }, { value: '90d', label: t('oldComments.last90') }]} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 rounded-xl bg-muted px-3 py-2.5">
        <p className="min-w-[9rem] flex-1 text-xs text-muted-foreground">{t('oldComments.summary', { count, skipped })}</p>
        <Button className="rounded-full" onClick={() => toast.info(t('previewToast'))}>
          {t('oldComments.run', { count: count - skipped })}
        </Button>
      </div>
    </PreviewCard>
  );
}

// P4 UI preview: sample comments for the moderation list.
const SAMPLE_COMMENTS = [
  { id: 'c1', user: 'priya.styles', text: 'Love this colour! Price please?', spam: false },
  { id: 'c2', user: 'free_followers_4u', text: 'Get 10k followers FREE, check my bio!!!', spam: true },
  { id: 'c3', user: 'rahul_m', text: 'Delivery to Pune possible?', spam: false },
  { id: 'c4', user: 'crypto.gains.daily', text: 'DM me to double your money in 7 days', spam: true },
  { id: 'c5', user: 'ananya.k', text: 'Ordered last week, still waiting for tracking', spam: false },
];

/** Feature 8: hide or delete comments, and auto-hide spam. */
function ModerationCard() {
  const t = useTranslations('P4Preview.instagram');
  const [comments, setComments] = useState(SAMPLE_COMMENTS);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [autoSpam, setAutoSpam] = useState(false);
  const [words, setWords] = useState('');
  const isHidden = (c: (typeof SAMPLE_COMMENTS)[number]) =>
    hidden.has(c.id) || (autoSpam && c.spam)
    || words.split(',').map((w) => w.trim().toLowerCase()).some((w) => w && c.text.toLowerCase().includes(w));
  const toggle = (id: string) => setHidden((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const remove = (id: string) => {
    setComments((prev) => prev.filter((c) => c.id !== id));
    toast.info(t('moderation.deleted'));
  };
  return (
    <PreviewCard icon={ShieldAlert} title={t('moderation.title')} hint={t('moderation.hint')}>
      <ToggleRow title={t('moderation.autoSpam')} hint={t('moderation.autoSpamHint')} checked={autoSpam} onChange={setAutoSpam} />
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-foreground">{t('moderation.words')}</span>
        <Input value={words} onChange={(e) => setWords(e.target.value)} placeholder={t('moderation.wordsPlaceholder')} className="rounded-xl bg-muted" />
      </label>
      <ul className="divide-y divide-border rounded-xl border">
        {comments.map((c) => {
          const off = isHidden(c);
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <div className={cn('min-w-[9rem] flex-1', off && 'opacity-50')}>
                <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                  @{c.user}
                  {c.spam && <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] text-red-700 dark:text-red-300">{t('moderation.spam')}</span>}
                  {off && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{t('moderation.hidden')}</span>}
                </p>
                <p className="text-sm text-foreground">{c.text}</p>
              </div>
              <div className="flex gap-1.5">
                <Button size="sm" variant="outline" className="rounded-full" onClick={() => toggle(c.id)} disabled={autoSpam && c.spam}>
                  <EyeOff className="size-3.5" aria-hidden />{off ? t('moderation.unhide') : t('moderation.hide')}
                </Button>
                <Button size="sm" variant="destructive" className="rounded-full" onClick={() => remove(c.id)}>
                  <Trash2 className="size-3.5" aria-hidden />{t('moderation.delete')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </PreviewCard>
  );
}

// P4 UI preview: sample ads and boosted posts.
const SAMPLE_ADS = [
  { id: 'a1', name: 'Diwali sale – carousel', kind: 'ad', status: 'active' },
  { id: 'a2', name: 'Linen shirts – boosted reel', kind: 'boost', status: 'active' },
  { id: 'a3', name: 'Summer clearance – story ad', kind: 'ad', status: 'ended' },
] as const;

/** Feature 9: comment DMs for a chosen ad or boosted post. */
function AdsCard() {
  const t = useTranslations('P4Preview.instagram');
  const [chosen, setChosen] = useState<string>(SAMPLE_ADS[0].id);
  // P4 UI preview: a sample keyword.
  const [keyword, setKeyword] = useState('PRICE');
  return (
    <PreviewCard icon={Megaphone} title={t('ads.title')} hint={t('ads.hint')}>
      <div role="radiogroup" aria-label={t('ads.title')} className="space-y-1.5">
        {SAMPLE_ADS.map((ad) => (
          <button key={ad.id} type="button" role="radio" aria-checked={chosen === ad.id} onClick={() => setChosen(ad.id)}
            className={cn('flex w-full flex-wrap items-center gap-2 rounded-xl border px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
              chosen === ad.id ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted')}>
            <span className="min-w-[9rem] flex-1 text-sm font-medium text-foreground">{ad.name}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{ad.kind === 'ad' ? t('ads.ad') : t('ads.boost')}</span>
            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium',
              ad.status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground')}>
              {ad.status === 'active' ? t('ads.active') : t('ads.ended')}
            </span>
          </button>
        ))}
      </div>
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-foreground">{t('ads.keyword')}</span>
        <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} className="rounded-xl bg-muted" />
      </label>
      <div className="flex justify-end">
        <Button className="rounded-full" onClick={() => toast.info(t('previewToast'))}>{t('ads.save')}</Button>
      </div>
    </PreviewCard>
  );
}

/** Feature 10: set up the auto DM before the post is published. */
function ScheduledPostCard() {
  const t = useTranslations('P4Preview.instagram');
  // P4 UI preview: sample keyword and DM; the scheduled post shown below is a sample too.
  const [keyword, setKeyword] = useState('LINK');
  const [dm, setDm] = useState('Here is the link you asked for: https://example.com/sale');
  const [goLive, setGoLive] = useState(true);
  return (
    <PreviewCard icon={CalendarClock} title={t('scheduled.title')} hint={t('scheduled.hint')}>
      <div className="flex flex-wrap items-center gap-3 rounded-xl bg-muted p-3">
        <span className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-card text-muted-foreground"><ImageIcon className="size-5" aria-hidden /></span>
        <div className="min-w-[9rem] flex-1">
          <p className="text-sm font-medium text-foreground">{t('scheduled.samplePost')}</p>
          <p className="text-xs text-muted-foreground">{t('scheduled.sampleWhen')}</p>
        </div>
        <span className="rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">{t('scheduled.status')}</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium text-foreground">{t('scheduled.keyword')}</span>
          <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} className="rounded-xl bg-muted" />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium text-foreground">{t('scheduled.dm')}</span>
          <Textarea value={dm} onChange={(e) => setDm(e.target.value)} rows={2} className="rounded-xl bg-muted" />
        </label>
      </div>
      <ToggleRow title={t('scheduled.goLive')} hint={t('scheduled.goLiveHint')} checked={goLive} onChange={setGoLive} />
    </PreviewCard>
  );
}

/** The Comments page's Tools view, part 1. */
export function CommentToolsPreview() {
  return (
    <div className="space-y-4">
      <OldCommentsCard />
      <ModerationCard />
      <AdsCard />
      <ScheduledPostCard />
    </div>
  );
}
