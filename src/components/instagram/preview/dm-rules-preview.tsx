'use client';

// P4 UI preview (System B): Instagram › Comments › Tools, part 2: how comment DMs are sent. Local state only.
// System A wires these onto the comment flow / account settings:
// - DM variations: 2-3 versions of the first DM, sent in turn or at random (the public replies already rotate
//   via IgReplyVariants; this adds the same for the private reply).
// - Backup public reply when Instagram refuses the DM (private-reply error or closed window), posted once.
// - Your own hourly DM limit (below Meta's, on top of the private-reply hourly guard) and a cap on
//   public replies per post.
// - Ignore replies under other people's comments (only top-level comments start the flow).
// - New trigger: someone shares your post into your DM (a media-share message webhook, a new trigger type).

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Forward, Gauge, LifeBuoy, MessagesSquare, Plus, Shuffle, Trash2 } from 'lucide-react';

import { PillChoice, PreviewCard, ToggleRow } from '@/components/preview/preview-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

const MAX_VARIATIONS = 3;

/** Feature 2: rotate 2-3 versions of the DM text. */
function VariationsCard() {
  const t = useTranslations('P4Preview.instagram');
  // P4 UI preview: sample DM versions.
  const [versions, setVersions] = useState([
    'Hey! Here is the link you asked for 👇 https://example.com/sale',
    'Thanks for your comment! Tap here for the details: https://example.com/sale',
  ]);
  const [mode, setMode] = useState<'turn' | 'random'>('turn');
  const set = (i: number, text: string) => setVersions((prev) => prev.map((v, n) => (n === i ? text : v)));
  return (
    <PreviewCard icon={Shuffle} title={t('variations.title')} hint={t('variations.hint')}>
      <div className="space-y-2">
        {versions.map((text, i) => (
          <div key={i} className="flex items-start gap-2">
            <label className="min-w-0 flex-1 space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('variations.version', { n: i + 1 })}</span>
              <Textarea value={text} onChange={(e) => set(i, e.target.value)} rows={2} className="rounded-xl bg-muted" />
            </label>
            {versions.length > 1 && (
              <Button size="icon-sm" variant="ghost" className="mt-6 rounded-full" aria-label={t('variations.remove', { n: i + 1 })}
                onClick={() => setVersions((prev) => prev.filter((_, n) => n !== i))}>
                <Trash2 aria-hidden />
              </Button>
            )}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {versions.length < MAX_VARIATIONS && (
          <Button variant="outline" className="rounded-full" onClick={() => setVersions((prev) => [...prev, ''])}>
            <Plus className="size-3.5" aria-hidden />{t('variations.add')}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">{t('variations.order')}</span>
        <PillChoice label={t('variations.order')} value={mode} onChange={setMode}
          options={[{ value: 'turn', label: t('variations.inTurn') }, { value: 'random', label: t('variations.random') }]} />
      </div>
    </PreviewCard>
  );
}

/** Feature 3: a backup public reply when Instagram refuses the DM. */
function BackupReplyCard() {
  const t = useTranslations('P4Preview.instagram');
  const [on, setOn] = useState(true);
  // P4 UI preview: a sample backup reply.
  const [text, setText] = useState('We tried to DM you but Instagram blocked it. Please message us and we will send the link!');
  return (
    <PreviewCard icon={LifeBuoy} title={t('backup.title')} hint={t('backup.hint')}>
      <ToggleRow title={t('backup.toggle')} checked={on} onChange={setOn} />
      {on && <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} aria-label={t('backup.title')} className="rounded-xl bg-muted" />}
    </PreviewCard>
  );
}

/** Features 4 and 6: your own hourly DM limit, a cap on public replies per post, ignore nested replies. */
function LimitsCard() {
  const t = useTranslations('P4Preview.instagram');
  // P4 UI preview: sample limits.
  const [hourly, setHourly] = useState('150');
  const [capOn, setCapOn] = useState(true);
  const [perPost, setPerPost] = useState('50');
  const [ignoreNested, setIgnoreNested] = useState(true);
  return (
    <PreviewCard icon={Gauge} title={t('limits.title')} hint={t('limits.hint')}>
      <label className="flex flex-wrap items-center gap-3">
        <span className="min-w-[9rem] flex-1">
          <span className="block text-sm font-medium text-foreground">{t('limits.hourly')}</span>
          <span className="block text-xs text-muted-foreground">{t('limits.hourlyHint')}</span>
        </span>
        <Input type="number" min={1} max={750} value={hourly} onChange={(e) => setHourly(e.target.value)} className="w-24 rounded-xl bg-muted" />
      </label>
      <ToggleRow title={t('limits.perPost')} hint={t('limits.perPostHint')} checked={capOn} onChange={setCapOn}>
        <Input type="number" min={1} value={perPost} onChange={(e) => setPerPost(e.target.value)} aria-label={t('limits.perPost')} className="w-24 rounded-xl bg-muted" />
        <span className="text-xs text-muted-foreground">{t('limits.perPostUnit')}</span>
      </ToggleRow>
      <ToggleRow title={t('limits.ignoreNested')} hint={t('limits.ignoreNestedHint')} checked={ignoreNested} onChange={setIgnoreNested} />
    </PreviewCard>
  );
}

/** Feature 5: trigger when someone shares your post into your DM. */
function ShareTriggerCard() {
  const t = useTranslations('P4Preview.instagram');
  // P4 UI preview: a sample reply.
  const [on, setOn] = useState(false);
  const [scope, setScope] = useState<'any' | 'chosen'>('any');
  const [reply, setReply] = useState('Thanks for sharing! Want 10% off? Reply YES 🎁');
  return (
    <PreviewCard icon={Forward} title={t('shareTrigger.title')} hint={t('shareTrigger.hint')}>
      <ToggleRow title={t('shareTrigger.toggle')} checked={on} onChange={setOn} />
      {on && (
        <div className="space-y-3">
          <PillChoice label={t('shareTrigger.which')} value={scope} onChange={setScope}
            options={[{ value: 'any', label: t('shareTrigger.anyPost') }, { value: 'chosen', label: t('shareTrigger.chosenPosts') }]} />
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">{t('shareTrigger.reply')}</span>
            <Textarea value={reply} onChange={(e) => setReply(e.target.value)} rows={2} className="rounded-xl bg-muted" />
          </label>
        </div>
      )}
    </PreviewCard>
  );
}

/** The Comments page's Tools view, part 2. */
export function DmRulesPreview() {
  const t = useTranslations('P4Preview.instagram');
  return (
    <section className="space-y-4" aria-labelledby="ig-dm-rules-preview">
      <h2 id="ig-dm-rules-preview" className="flex items-center gap-2 px-1 text-base font-semibold text-foreground">
        <MessagesSquare className="size-4 text-muted-foreground" aria-hidden />{t('dmRulesTitle')}
      </h2>
      <VariationsCard />
      <BackupReplyCard />
      <LimitsCard />
      <ShareTriggerCard />
    </section>
  );
}
