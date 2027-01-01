'use client';

// Instagram's guided setups (Stage 2, plan item 10; Stage 5 5F): three short forms that turn a few
// answers into an ordinary draft Instagram flow, reviewed and published in the flow builder; nothing
// runs until it is published. They open as a side sheet over My Automations (/automation?wizard=…, or
// ?edit=<flow id> to read a flow's answers back); there is no separate Quick automations page any more.
// Creating flows needs an agent or above (the server enforces it too).
//
// The sheet is the widest side sheet (2xl): the form on the left and a live phone preview on the right
// whose Post, Comments and DM tabs sit in the sheet's top bar (the tab follows the field being edited),
// so the phone gets the side's full height; stacked on phones. Message
// fields count down Instagram's 1,000-byte limit. The comment setups choose which posts, which words and
// up to 3 (5 with v3.3-a's switch) rotating public replies; the link setup can also ask for an email and a follow before the link, and
// send a follow-up some hours later when the link was not opened.
//
// The form reads top to bottom as the conversation runs: each step sits on a timeline with its own icon and a
// short summary of what is chosen, and its choices or boxes in one card beside it.

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  ArrowLeft, AtSign, Clapperboard, Clock, Gift, Heart, Image as ImageIcon, Link2, ListChecks, MessageCircle, Phone, Plus,
  Send, Sparkles, UserPlus, Video, X, type LucideIcon,
} from 'lucide-react';

import { maxReplyVariants } from '@/components/flows/nodes/ig-node-config';
import { FollowGateOptions } from '@/components/flows/forms/follow-gate-options';
import { IgPostPicker, useFollowGateV2Enabled, useInstagramAccounts, usePublicReplyV2Enabled } from '@/components/flows/triggers/ig-post-picker';
import { AndroidPhone } from '@/components/instagram/android-phone';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import type { InstagramMedia } from '@/lib/instagram/graph';
import {
  DEFAULT_FOLLOW_UP_HOURS, FOLLOW_UP_HOURS, formFieldFor, keywordList, previewHandle, wizardAnswersFromFlow, wizardBody, wizardFormProblem,
  type CommentChoices, type FieldProblem, type LinkRow, type WizardAnswers, type WizardId as Wizard,
} from '@/lib/instagram/wizard-form';
import { cn } from '@/lib/utils';

const WIZARDS: Array<{ id: Wizard; key: 'commentLinks' | 'growFollowers' | 'storyLeads'; icon: typeof MessageCircle }> = [
  { id: 'comment_links', key: 'commentLinks', icon: MessageCircle },
  { id: 'grow_followers', key: 'growFollowers', icon: UserPlus },
  { id: 'story_leads', key: 'storyLeads', icon: Sparkles },
];

type Values = Record<string, string>;
const MAX_MORE_LINKS = 2;

/** Instagram's text limit (graph-limits.ts): 1,000 bytes. */
const MESSAGE_BYTES = 1000;
const byteLength = (value: string) => new TextEncoder().encode(value).length;

type PreviewTab = 'post' | 'comments' | 'dm';
/** The preview tab that shows a field. */
const FIELD_TAB: Record<string, PreviewTab> = { media_ids: 'post', keywords: 'comments', public_reply: 'comments' };
const isWizard = (value: string | null): value is Wizard => WIZARDS.some((w) => w.id === value);

const freshChoices = (reply: string): CommentChoices => ({
  postScope: 'any', mediaIds: [], words: 'any', replyOn: true, replies: [reply], askEmail: false, askFollow: false, moreLinks: [],
  followUp: false, followUpHours: DEFAULT_FOLLOW_UP_HOURS,
});

/** One request to open the sheet: a setup to start or a flow to read back; `n` is new for every open. */
export interface GuidedSetupRequest {
  wizard: string | null;
  editId: string | null;
  n: number;
}

/**
 * The guided setup sheet, opened over My Automations: `request.wizard` starts a new setup, `request.editId`
 * reads a flow's answers back (falling back to the flow builder when the form can't show it). Each request
 * opens once, even the same setup again. `onClose(changed)` clears the request; `changed` means a new draft
 * was saved and the list should reload. `onCreated` runs for a new setup's draft before the builder opens
 * (My Automations files it in the picked folder).
 */
export function GuidedSetupSheet({ request, onClose, onCreated, onCreatedForPost }: {
  request: GuidedSetupRequest | null;
  onClose: (changed: boolean) => void;
  onCreated?: (flowId: string) => Promise<void>;
  /** Opened from a post made here (v3.3-e): the automation waits for that post, and this gets it instead of the builder opening. */
  onCreatedForPost?: (flow: { id: string; name: string; code: string }) => void;
}) {
  const requested = request?.wizard ?? null;
  const editId = request?.editId ?? null;
  const requestNo = request?.n ?? 0;
  const t = useTranslations('Instagram.quickAutomations');
  const router = useRouter();
  const canCreate = useCan('send-messages');
  const [creating, setCreating] = useState(false);
  const [wizard, setWizard] = useState<Wizard | null>(null);
  const [values, setValues] = useState<Values>({});
  const [choices, setChoices] = useState<CommentChoices>(() => freshChoices(''));
  const [reactions, setReactions] = useState(false);
  const [fieldError, setFieldError] = useState<{ field: string; problem: FieldProblem } | null>(null);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('dm');
  const [posts, setPosts] = useState<InstagramMedia[]>([]);
  // The account the posts are picked from (2+ accounts); the preview shows it too.
  const [postsAccount, setPostsAccount] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const editorPath = (id: string) => channelPath('instagram', 'flows', id);

  // A requested setup opens once per request, for anyone who may create flows.
  useEffect(() => {
    if (!canCreate || !isWizard(requested)) return;
    setEditing(null);
    openWizard(requested);
    // openWizard only reads the translations, which are stable for the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestNo, canCreate]);

  // An edit reads the flow; a re-run (Strict Mode, a new id) cancels the earlier read and starts its own.
  useEffect(() => {
    if (!editId || !canCreate) return;
    let cancelled = false;
    void (async () => {
      const res = await authFetch(`/api/flows/${encodeURIComponent(editId)}`).catch(() => null);
      const json = res?.ok ? ((await res.json().catch(() => null)) as { flow?: { name?: string } & Parameters<typeof wizardAnswersFromFlow>[0]; nodes?: Parameters<typeof wizardAnswersFromFlow>[1] } | null) : null;
      if (cancelled) return;
      const answers = json?.flow && json.nodes ? wizardAnswersFromFlow(json.flow, json.nodes) : null;
      // Anything the form can't show (or a flow it can't read) opens in the flow builder, as before.
      if (!answers) {
        router.replace(editorPath(editId));
        return;
      }
      setEditing({ id: editId, name: json?.flow?.name ?? '' });
      openWizard(answers.wizard, answers);
    })();
    return () => {
      cancelled = true;
    };
    // openWizard and editorPath only read stable values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestNo, canCreate]);

  const close = (changed = false) => {
    setWizard(null);
    setEditing(null);
    onClose(changed);
  };

  function openWizard(id: Wizard, answers?: WizardAnswers) {
    const key = WIZARDS.find((w) => w.id === id)!.key;
    const d = (name: string) => t(`defaults.${key}.${name}`);
    // Only the opened setup's defaults: building all three with one setup's key asks for strings it doesn't have.
    const defaults: Record<Wizard, () => Values> = {
      comment_links: () => ({
        keywords: '', message: d('message'), opt_in_label: d('optInLabel'),
        email_prompt: d('emailPrompt'), email_error: d('emailError'), follow_prompt: d('followPrompt'), followed_label: d('followedButton'),
        card_title: d('cardTitle'), link_label: d('linkLabel'), link_url: '', follow_up_text: d('followUp'),
      }),
      grow_followers: () => ({
        keywords: '', message: d('message'), opt_in_label: d('optInLabel'),
        follow_prompt: d('followPrompt'), followed_label: d('followedButton'), reward_title: d('rewardTitle'),
        reward_label: d('rewardButton'), reward_url: '',
      }),
      story_leads: () => ({ keywords: '', email_prompt: d('emailPrompt'), email_error: d('emailError'), thanks: d('thanks') }),
    };
    // A flow read back (?edit=) lays its answers over the defaults, so a step it has switched off still has copy when switched on.
    setValues({ ...defaults[id](), ...answers?.values });
    const fresh = freshChoices(id === 'story_leads' ? '' : d('publicReply'));
    setChoices(answers ? { ...answers.choices, replies: answers.choices.replies.length ? answers.choices.replies : fresh.replies }
      : onCreatedForPost ? { ...fresh, postScope: 'caption_code' } : fresh);
    setReactions(answers?.reactions ?? false);
    setFieldError(null);
    setPostsAccount(null);
    setPreviewTab(id === 'story_leads' ? 'dm' : 'post');
    setWizard(id);
  }

  async function finishWizard() {
    if (!wizard) return;
    const local = wizardFormProblem(wizard, values, choices);
    if (local) {
      setFieldError(local);
      if (local.field === 'media_ids') setPreviewTab('post');
      return;
    }
    setCreating(true);
    setFieldError(null);
    try {
      const res = await authFetch('/api/instagram/wizards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wizardBody(wizard, values, choices, reactions)),
      });
      const json = (await res.json().catch(() => ({}))) as {
        flow?: { id: string; name: string; caption_code?: string }; error?: string; message?: string; field?: string; problem?: FieldProblem;
      };
      if (res.status === 400 && json.field) {
        // Shown under its box; a field the form has no box for (the body, the post scope) becomes a toast.
        const box = formFieldFor(wizard, json.field);
        if (box) setFieldError({ field: box, problem: json.problem ?? 'invalid' });
        else toast.error(json.error ?? t('errors.invalid'));
        return;
      }
      if (!res.ok || !json.flow) throw new Error(json.message ?? json.error);
      if (editing) {
        // The original flow stays as it is; the answers become a new draft in the list.
        toast.success(t('savedAsNew'));
        close(true);
        return;
      }
      if (onCreatedForPost) {
        if (!json.flow.caption_code) throw new Error();
        onCreatedForPost({ id: json.flow.id, name: json.flow.name, code: json.flow.caption_code });
        toast.success(t('createdForPost'));
        close();
        return;
      }
      await onCreated?.(json.flow.id);
      setWizard(null);
      toast.success(t('created'));
      router.push(channelPath('instagram', 'flows', json.flow.id));
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('createFailed'));
    } finally {
      setCreating(false);
    }
  }

  const active = WIZARDS.find((w) => w.id === wizard);

  return (
    <Sheet open={wizard !== null} onOpenChange={(open) => { if (!open && !creating) close(); }}>
      <SheetContent data-support-area="automation.guided-setup" side="right" size="2xl" className="gap-0 p-0">
        {active && (
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void finishWizard();
            }}
          >
            <SheetHeader className="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/50 pr-12">
              <div className="flex min-w-0 flex-col gap-1">
                <SheetTitle>{t(`${active.key}.title`)}</SheetTitle>
                <SheetDescription>{editing ? t('editNote', { name: editing.name }) : t(`${active.key}.description`)}</SheetDescription>
              </div>
              {/* Beside the form (1024px and wider) the preview's tabs live up here, so the phone gets all the height. */}
              <div className="hidden lg:block"><WizardPreviewTabs wizard={active.id} tab={previewTab} onTab={setPreviewTab} /></div>
            </SheetHeader>
            <div data-wizard-scroll className="grid min-h-0 flex-1 grid-cols-1 content-start gap-6 overflow-y-auto p-4 lg:grid-cols-[minmax(0,1fr)_auto]">
              <div className="min-w-0" onFocusCapture={(event) => {
                const name = (event.target as HTMLElement).closest<HTMLElement>('[data-field]')?.dataset.field;
                if (name) setPreviewTab(FIELD_TAB[name] ?? 'dm');
              }}>
                <WizardFields
                  wizard={active.id}
                  values={values}
                  onChange={(name, value) => setValues((current) => ({ ...current, [name]: value }))}
                  choices={choices}
                  onChoices={(patch) => setChoices((current) => ({ ...current, ...patch }))}
                  onPosts={setPosts}
                  postsAccount={postsAccount}
                  onPostsAccount={setPostsAccount}
                  reactions={reactions}
                  onReactions={setReactions}
                  error={fieldError}
                />
              </div>
              <div className="lg:sticky lg:top-0 lg:self-start">
                <WizardPreview wizard={active.id} values={values} choices={choices} posts={posts} postsAccount={postsAccount}
                  tab={previewTab} onTab={setPreviewTab} />
              </div>
            </div>
            <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
              {editing && (
                <Button type="button" variant="ghost" className="mr-auto" disabled={creating} onClick={() => router.push(editorPath(editing.id))}>
                  {t('openEditor')}
                </Button>
              )}
              <Button type="button" variant="outline" disabled={creating} onClick={() => close()}>{t('cancel')}</Button>
              <Button type="submit" disabled={creating}>{creating ? t('creating') : t(editing ? 'saveAsNew' : 'finish')}</Button>
            </SheetFooter>
          </form>
        )}
      </SheetContent>
    </Sheet>
  );
}


/** The setup's steps, in the order the conversation runs: a timeline down the left. */
function Steps({ children }: { children: ReactNode }) {
  return <ol className="space-y-0">{children}</ol>;
}

/**
 * One step on the timeline: its icon on the rail (a line runs on to the next step), its title and a short
 * summary of what is chosen, then its choices or boxes.
 */
function Section({ icon: Icon, title, summary, children }: { icon: LucideIcon; title: string; summary?: string; children: ReactNode }) {
  return (
    <li className="group/step relative pb-7 pl-11 last:pb-0">
      <span aria-hidden className="bg-border absolute top-9 bottom-1 left-4 w-px group-last/step:hidden" />
      <span aria-hidden className="bg-primary/10 text-primary ring-background absolute top-0 left-0 inline-flex size-8 items-center justify-center rounded-full ring-4">
        <Icon className="size-4" />
      </span>
      <section className="space-y-2.5">
        <div className="flex min-h-8 flex-col justify-center">
          <h3 className="text-foreground text-sm font-semibold">{title}</h3>
          {summary && <p className="text-muted-foreground truncate text-xs">{summary}</p>}
        </div>
        {children}
      </section>
    </li>
  );
}

/** Boxes of one step together in a card, as the choice lists and switch rows are. */
function Card({ children }: { children: ReactNode }) {
  return <div className="border-border/70 bg-background space-y-3 rounded-xl border px-3.5 py-3">{children}</div>;
}

/** An on/off row; what it switches on opens below it. */
function SwitchRow({ label, help, checked, onChange, children }: {
  label: string; help?: string; checked: boolean; onChange: (value: boolean) => void; children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="border-border/70 bg-background rounded-xl border px-3.5 py-3">
      <div className="flex min-h-6 items-start justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor={id} className="text-foreground text-sm font-medium">{label}</Label>
          {help && <p className="text-muted-foreground mt-0.5 text-xs">{help}</p>}
        </div>
        <Switch id={id} checked={checked} onCheckedChange={onChange} />
      </div>
      {checked && children && <div className="border-border/60 mt-3 space-y-3 border-t pt-3">{children}</div>}
    </div>
  );
}

function WizardFields({
  wizard, values, onChange, choices, onChoices, onPosts, postsAccount, onPostsAccount, reactions, onReactions, error,
}: {
  wizard: Wizard;
  values: Values;
  onChange: (name: string, value: string) => void;
  choices: CommentChoices;
  onChoices: (patch: Partial<CommentChoices>) => void;
  onPosts: (posts: InstagramMedia[]) => void;
  postsAccount: string | null;
  onPostsAccount: (id: string) => void;
  reactions: boolean;
  onReactions: (value: boolean) => void;
  error: { field: string; problem: FieldProblem } | null;
}) {
  const t = useTranslations('Instagram.quickAutomations');
  const followV2 = useFollowGateV2Enabled();
  const tFollow = useTranslations('Flows.nodes.igProfile');
  const maxReplies = maxReplyVariants(usePublicReplyV2Enabled());
  const accounts = useInstagramAccounts();
  const hoursLabelId = useId();
  const pickerAccount = postsAccount ?? accounts[0]?.id ?? null;
  const errorFor = (name: string) => (error?.field === name ? t(`errors.${error.problem}`) : undefined);
  const field = (name: string, label: string, options: { help?: string; long?: boolean; type?: string; required?: boolean } = {}) => (
    <Field key={name} name={name} label={label} help={options.help} error={errorFor(name)}>
      {(id, describedBy) => {
        const shared = {
          id,
          'data-field': name,
          value: values[name] ?? '',
          required: options.required,
          'aria-invalid': error?.field === name || undefined,
          'aria-describedby': describedBy,
        };
        return options.long ? (
          <>
            <Textarea {...shared} rows={3} onChange={(e) => onChange(name, e.target.value)} />
            <CharactersLeft value={values[name] ?? ''} />
          </>
        ) : (
          <Input {...shared} type={options.type ?? 'text'} onChange={(e) => onChange(name, e.target.value)} />
        );
      }}
    </Field>
  );

  if (wizard === 'story_leads') {
    return (
      <Steps>
        <Section icon={Sparkles} title={t('storyWhen')} summary={keywordList(values.keywords ?? '').join(', ') || t('wordsAny')}>
          <Card>
            {field('keywords', t('storyKeyword'), { help: t('storyKeywordHelp') })}
            <label className="text-foreground flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <Checkbox checked={reactions} onCheckedChange={(checked) => onReactions(checked === true)} />
              {t('reactions')}
            </label>
          </Card>
        </Section>
        <Section icon={AtSign} title={t('storyAsk')}>
          <Card>
            {field('email_prompt', t('emailPrompt'), { long: true, required: true })}
            {field('email_error', t('emailError'), { long: true })}
          </Card>
        </Section>
        <Section icon={Heart} title={t('storyThen')}>
          <Card>{field('thanks', t('thanks'), { long: true, required: true })}</Card>
        </Section>
      </Steps>
    );
  }

  const followOptions = (
    <div data-field="follow_options" className="empty:hidden">
      <FollowGateOptions remember={choices.followRemember === true} tries={choices.followMaxTries} error={errorFor('follow_max_tries') ?? errorFor('follow_remember')}
        onRemember={(followRemember) => onChoices({ followRemember })} onTries={(followMaxTries) => onChoices({ followMaxTries })} />
      {followV2 === false && (choices.followRemember || choices.followMaxTries !== undefined) && (
        <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-400">{tFollow('followOptionsOff')}</p>
      )}
    </div>
  );
  const examples = keywordList(t('wordExamples'));
  const addExample = (word: string) => {
    const current = keywordList(values.keywords ?? '');
    if (current.some((w) => w.toLowerCase() === word.toLowerCase())) return;
    onChange('keywords', [...current, word].join(', '));
  };
  const replies = choices.replies.length ? choices.replies : [''];
  const setReply = (i: number, text: string) => onChoices({ replies: replies.map((r, j) => (j === i ? text : r)) });
  const setLink = (i: number, patch: Partial<LinkRow>) =>
    onChoices({ moreLinks: choices.moreLinks.map((row, j) => (j === i ? { ...row, ...patch } : row)) });

  const scopeSummary = choices.postScope === 'specific'
    ? (choices.mediaIds.length ? t('postsChosen', { count: choices.mediaIds.length }) : t('scopeSpecific'))
    : t(choices.postScope === 'any' ? 'scopeAny' : choices.postScope === 'caption_code' ? 'scopeThisPost' : 'scopeNext');
  const words = keywordList(values.keywords ?? '');
  const wordsSummary = choices.words === 'any' ? t('wordsAny') : words.join(', ') || t('wordsSpecific');

  return (
    <Steps>
      <Section icon={Clapperboard} title={t('whenComments')} summary={scopeSummary}>
        {choices.postScope === 'caption_code' ? (
          <Card><p className="text-foreground text-sm font-medium">{t('scopeThisPost')}</p></Card>
        ) : <ChoiceList label={t('whenComments')} field="media_ids">
          <ChoiceRow name="post_scope" value="specific" checked={choices.postScope === 'specific'} label={t('scopeSpecific')}
            onChoose={() => onChoices({ postScope: 'specific' })}>
            <div className="space-y-2">
              {accounts.length > 1 && (
                <div className="text-muted-foreground flex items-center gap-2 text-xs">
                  <span>{t('postsFrom')}</span>
                  <Select value={pickerAccount ?? ''} onValueChange={(v) => { if (typeof v === 'string' && v) onPostsAccount(v); }}>
                    <SelectTrigger aria-label={t('postsFrom')} className="min-h-11 text-xs sm:min-h-8">
                      <SelectValue>{accounts.find((a) => a.id === pickerAccount)?.label ?? ''}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {pickerAccount ? (
                <IgPostPicker key={pickerAccount} accountId={pickerAccount} selected={choices.mediaIds} onLoaded={onPosts} paged
                  onToggle={(id) => onChoices({
                    mediaIds: choices.mediaIds.includes(id) ? choices.mediaIds.filter((m) => m !== id) : [...choices.mediaIds, id],
                  })} />
              ) : (
                <p className="text-muted-foreground text-xs">{t('noAccount')}</p>
              )}
              {errorFor('media_ids') && <p className="text-destructive text-xs" role="alert">{errorFor('media_ids')}</p>}
            </div>
          </ChoiceRow>
          <ChoiceRow name="post_scope" value="any" checked={choices.postScope === 'any'} label={t('scopeAny')} help={t('scopeAnyHelp')}
            onChoose={() => onChoices({ postScope: 'any' })} />
          <ChoiceRow name="post_scope" value="next" checked={choices.postScope === 'next'} label={t('scopeNext')} help={t('scopeNextHelp')}
            onChoose={() => onChoices({ postScope: 'next' })} />
        </ChoiceList>}
      </Section>

      <Section icon={MessageCircle} title={t('commentHas')} summary={wordsSummary}>
        <ChoiceList label={t('commentHas')}>
          <ChoiceRow name="words" value="specific" checked={choices.words === 'specific'} label={t('wordsSpecific')}
            onChoose={() => onChoices({ words: 'specific' })}>
            <div className="space-y-2">
              {field('keywords', t('keyword'), { help: t('wordsHelp') })}
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">{t('wordsTry')}</span>
                {examples.map((word) => (
                  <button key={word} type="button" onClick={() => addExample(word)}
                    className="border-primary/30 bg-primary/5 text-primary hover:bg-primary/10 relative rounded-full border px-2.5 py-0.5 font-medium after:absolute after:-inset-y-2.5 after:inset-x-0 after:content-['']">
                    {word}
                  </button>
                ))}
              </div>
            </div>
          </ChoiceRow>
          <ChoiceRow name="words" value="any" checked={choices.words === 'any'} label={t('wordsAny')} help={t('wordsAnyHelp')}
            onChoose={() => onChoices({ words: 'any' })} />
        </ChoiceList>
        <SwitchRow label={t('replyUnder')} help={t('replyUnderHelp', { max: maxReplies })} checked={choices.replyOn} onChange={(replyOn) => onChoices({ replyOn })}>
          <div className="space-y-2" data-field="public_reply">
            {replies.map((reply, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input value={reply} aria-label={t('replyN', { n: i + 1 })} data-field="public_reply"
                  aria-invalid={error?.field === 'public_reply' || undefined} onChange={(e) => setReply(i, e.target.value)} />
                {replies.length > 1 && (
                  <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={t('removeReply', { n: i + 1 })}
                    onClick={() => onChoices({ replies: replies.filter((_, j) => j !== i) })}>
                    <X className="size-4" />
                  </Button>
                )}
              </div>
            ))}
            {replies.length < maxReplies && (
              <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-7" onClick={() => onChoices({ replies: [...replies, ''] })}>
                <Plus className="size-3.5" />{t('addReply')}
              </Button>
            )}
            {errorFor('public_reply') && <p className="text-destructive text-xs" role="alert">{errorFor('public_reply')}</p>}
          </div>
        </SwitchRow>
      </Section>

      <Section icon={Send} title={t('theyGetDm')}>
        <Card>
          {field('message', t('message'), { long: true, required: true })}
          {field('opt_in_label', t('optInLabel'), { help: t('optInHelp') })}
        </Card>
      </Section>

      {wizard === 'comment_links' ? (
        <>
          {/* In the order the DM asks: the email, then the follow. */}
          <Section icon={ListChecks} title={t('beforeLink')}>
            <SwitchRow label={t('askEmail')} help={t('askEmailHelp')} checked={choices.askEmail}
              onChange={(askEmail) => onChoices({ askEmail })}>
              {field('email_prompt', t('emailPrompt'), { long: true })}
              {field('email_error', t('emailError'), { long: true })}
            </SwitchRow>
            <SwitchRow label={t('askFollow')} help={t('askFollowHelp')} checked={choices.askFollow}
              onChange={(askFollow) => onChoices({ askFollow })}>
              {field('follow_prompt', t('followPrompt'), { long: true })}
              {field('followed_label', t('followedButtonLabel'))}
              {followOptions}
            </SwitchRow>
          </Section>
          <Section icon={Link2} title={t('theLink')} summary={values.link_url?.trim() || undefined}>
            <Card>
              {field('card_title', t('cardTitle'))}
              <div className="grid gap-3 sm:grid-cols-2">
                {field('link_label', t('linkLabel'))}
                {field('link_url', t('link'), { type: 'url', required: true })}
              </div>
              {choices.moreLinks.map((row, i) => (
                <div key={i} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]" data-field="more_links">
                  <div className="space-y-1.5">
                    <Label className="text-xs">{t('linkLabelN', { n: i + 2 })}</Label>
                    <Input value={row.label} onChange={(e) => setLink(i, { label: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs">{t('linkN', { n: i + 2 })}</Label>
                    <Input type="url" value={row.url} onChange={(e) => setLink(i, { url: e.target.value })} />
                  </div>
                  <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={t('removeLink', { n: i + 2 })}
                    onClick={() => onChoices({ moreLinks: choices.moreLinks.filter((_, j) => j !== i) })}>
                    <X className="size-4" />
                  </Button>
                </div>
              ))}
              {choices.moreLinks.length < MAX_MORE_LINKS && (
                <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-7"
                  onClick={() => onChoices({ moreLinks: [...choices.moreLinks, { label: '', url: '' }] })}>
                  <Plus className="size-3.5" />{t('addLink')}
                </Button>
              )}
              {errorFor('more_links') && <p className="text-destructive text-xs" role="alert">{errorFor('more_links')}</p>}
            </Card>
          </Section>
          <Section icon={Clock} title={t('afterLink')}
            summary={choices.followUp ? t('followUpHours', { count: choices.followUpHours }) : undefined}>
            <SwitchRow label={t('followUp')} help={t('followUpHelp')} checked={choices.followUp} onChange={(followUp) => onChoices({ followUp })}>
              <div className="space-y-1.5" data-field="follow_up_hours">
                <p className="text-foreground text-sm font-medium" id={hoursLabelId}>{t('followUpAfter')}</p>
                {/* The delays as one row of choices, all in view (no dropdown). */}
                <div role="radiogroup" aria-labelledby={hoursLabelId} className="flex flex-wrap gap-1.5">
                  {FOLLOW_UP_HOURS.map((hours) => {
                    const on = choices.followUpHours === hours;
                    return (
                      <button key={hours} type="button" role="radio" aria-checked={on} onClick={() => onChoices({ followUpHours: hours })}
                        className={cn('min-h-11 rounded-full border px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:min-h-8',
                          on ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background text-foreground hover:bg-muted')}>
                        {t('followUpHours', { count: hours })}
                      </button>
                    );
                  })}
                </div>
                {errorFor('follow_up_hours') && <p className="text-destructive text-xs" role="alert">{errorFor('follow_up_hours')}</p>}
              </div>
              {field('follow_up_text', t('followUpText'), { long: true })}
              <p className="text-muted-foreground text-xs">{t('followUpNote')}</p>
            </SwitchRow>
          </Section>
        </>
      ) : (
        <Section icon={Gift} title={t('beforeReward')} summary={values.reward_url?.trim() || undefined}>
          <Card>
            {field('follow_prompt', t('followPrompt'), { long: true })}
            {field('followed_label', t('followedButtonLabel'))}
            {!(followV2 && choices.followRemember) && <p className="text-muted-foreground text-xs">{t('followGateNote')}</p>}
            {followOptions}
          </Card>
          <Card>
            {field('reward_title', t('rewardTitle'))}
            {field('reward_label', t('rewardButton'))}
            {field('reward_url', t('reward'), { type: 'url', required: true })}
          </Card>
        </Section>
      )}
    </Steps>
  );
}

function Field({ name, label, help, error, children }: {
  name: string;
  label: string;
  help?: string;
  error?: string;
  children: (id: string, describedBy: string | undefined) => ReactNode;
}) {
  const id = `${useId()}-${name}`;
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children(id, describedBy)}
      {help && <p id={helpId} className="text-muted-foreground text-xs">{help}</p>}
      {error && <p id={errorId} className="text-destructive text-xs" role="alert">{error}</p>}
    </div>
  );
}

/** Bytes left of Instagram's 1,000-byte message limit, counted down as the author types. */
function CharactersLeft({ value }: { value: string }) {
  const t = useTranslations('Instagram.quickAutomations.preview');
  const left = MESSAGE_BYTES - byteLength(value);
  return (
    <p className={cn('text-right text-[11px] tabular-nums', left < 0 ? 'text-destructive' : 'text-muted-foreground')} aria-live="polite">
      {t('remaining', { count: left })}
    </p>
  );
}

/** A grey avatar circle, as Instagram shows a profile without a picture. */
const Avatar = ({ size = 'size-6' }: { size?: string }) => <span className={cn('shrink-0 rounded-full bg-gradient-to-br from-amber-400 via-pink-500 to-violet-600', size)} aria-hidden />;

/** A live Android-phone preview of what the setup sends: the post, the comment thread and the DMs. */
const WIZARD_PHONE_W = 304;
const WIZARD_PHONE_H = 636;

/** The phone's scale beside the form: the scrolling area's height less its padding, up to a little over life size. */
function useWizardPhoneScale(ref: RefObject<HTMLElement | null>): number {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const aside = ref.current;
    const area = aside?.closest<HTMLElement>('[data-wizard-scroll]');
    if (!aside || !area) return;
    const wide = window.matchMedia('(min-width: 1024px)');
    const update = () => {
      const style = getComputedStyle(area);
      const room = area.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      setScale(wide.matches ? Math.max(0.5, Math.min(1.15, room / WIZARD_PHONE_H)) : 1);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(area);
    wide.addEventListener('change', update);
    return () => { observer.disconnect(); wide.removeEventListener('change', update); };
  }, [ref]);
  return scale;
}

/** The preview's tabs: Post, Comments and DM for the comment setups; the story setup has only the DM. */
const previewTabsFor = (wizard: Wizard): PreviewTab[] => (wizard === 'story_leads' ? ['dm'] : ['post', 'comments', 'dm']);

/** The preview's Post / Comments / DM tabs, in the sheet's top bar (nothing when there is only one). */
function WizardPreviewTabs({ wizard, tab, onTab }: { wizard: Wizard; tab: PreviewTab; onTab: (tab: PreviewTab) => void }) {
  const t = useTranslations('Instagram.quickAutomations.preview');
  const tabs = previewTabsFor(wizard);
  if (tabs.length < 2) return null;
  return (
    <SegmentedControl aria-label={t('title')} size="sm" value={tab} onValueChange={onTab}
      options={tabs.map((name) => ({ value: name, label: t(name) }))} />
  );
}

function WizardPreview({ wizard, values, choices, posts, postsAccount, tab, onTab }: {
  wizard: Wizard; values: Values; choices: CommentChoices; posts: InstagramMedia[]; postsAccount: string | null;
  tab: PreviewTab; onTab: (tab: PreviewTab) => void;
}) {
  const t = useTranslations('Instagram.quickAutomations.preview');
  const accounts = useInstagramAccounts();
  const asideRef = useRef<HTMLElement>(null);
  const scale = useWizardPhoneScale(asideRef);
  // The posts picker starts on the first account, so the preview does too.
  const shown = wizard === 'story_leads' ? null : (postsAccount ?? accounts[0]?.id ?? null);
  const handle = previewHandle(accounts, shown) ?? t('yourAccount');
  const v = (name: string) => values[name] ?? '';
  const words = choices.words === 'specific' ? keywordList(v('keywords')) : [];
  const comment = (wizard === 'story_leads' ? keywordList(v('keywords'))[0] : words[0]) ?? t('anyWord');
  const chosen = choices.postScope === 'specific' ? posts.find((p) => choices.mediaIds.includes(p.id)) : undefined;
  const replies = choices.replyOn ? choices.replies.map((r) => r.trim()).filter(Boolean) : [];

  const bot = (text: string, key: string, button?: string) => text.trim() ? (
    <div key={key} className="flex items-end gap-1.5">
      <Avatar size="size-5" />
      <div className="max-w-[80%] overflow-hidden rounded-2xl rounded-bl-md bg-[#efefef] dark:bg-[#262626]">
        <p className="whitespace-pre-wrap break-words px-3 py-2 text-[11px] leading-snug">{text}</p>
        {button?.trim() && <p className="mx-2 mb-2 rounded-lg bg-white py-1.5 dark:bg-[#363636] text-center text-[11px] font-medium">{button}</p>}
      </div>
    </div>
  ) : null;
  const me = (text: string, key: string) => text.trim() ? (
    <p key={key} className="ml-auto max-w-[75%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-violet-600 px-3 py-2 text-[11px] text-white">{text}</p>
  ) : null;
  const card = (title: string, buttons: string[], key: string) => (
    <div key={key} className="flex items-end gap-1.5">
      <Avatar size="size-5" />
      <div className="w-[80%] overflow-hidden rounded-2xl bg-[#efefef] dark:bg-[#262626]">
        <div className="flex h-16 items-center justify-center bg-black/[0.06] dark:bg-[#363636]"><ImageIcon className="size-5 text-black/40 dark:text-white/40" aria-hidden /></div>
        <p className="px-3 py-2 text-[11px] font-semibold">{title || t('cardPlaceholder')}</p>
        {buttons.filter((b) => b.trim()).map((b, i) => (
          <p key={i} className="border-t border-black/10 py-1.5 text-center text-[11px] font-medium text-[#0b62d6] dark:border-white/10 dark:text-[#4aa3ff]">{b}</p>
        ))}
      </div>
    </div>
  );

  let header: ReactNode;
  let body: ReactNode;
  let footer: ReactNode = null;
  if (tab === 'post') {
    header = (
      <div className="flex items-center gap-3 px-3 py-2">
        <ArrowLeft className="size-4" aria-hidden />
        <div className="leading-tight">
          <p className="text-[10px] font-semibold uppercase text-black/45 dark:text-white/50">{handle}</p>
          <p className="text-xs font-semibold">{t('postsHeader')}</p>
        </div>
      </div>
    );
    const placeholder = choices.postScope === 'next' ? t('worksOnNext') : choices.postScope === 'any' ? t('worksOnAny')
      : choices.postScope === 'caption_code' ? t('worksOnThisPost') : t('pickAPost');
    body = (
      <div>
        <div className="flex items-center gap-2 px-3 py-2"><Avatar /><span className="text-[11px] font-semibold">{handle}</span></div>
        {chosen?.previewUrl ? (
          <div className="relative">
            {/* eslint-disable-next-line @next/next/no-img-element -- Instagram CDN URLs; next/image would need every CDN host configured. */}
            <img src={chosen.previewUrl} alt={chosen.caption ?? ''} className="aspect-square w-full object-cover" referrerPolicy="no-referrer" />
            {chosen.isReel && <Clapperboard className="absolute top-2 right-2 size-4 drop-shadow" aria-label={t('reel')} />}
          </div>
        ) : (
          <div className="flex aspect-square items-center justify-center bg-[#efefef] px-8 text-center text-xs text-black/55 dark:bg-[#121212] dark:text-white/60">{placeholder}</div>
        )}
        {chosen?.caption && <p className="line-clamp-2 px-3 py-2 text-[11px]"><span className="font-semibold">{handle}</span> {chosen.caption}</p>}
        {choices.postScope === 'specific' && choices.mediaIds.length > 1 && (
          <p className="px-3 pb-2 text-[10px] text-black/45 dark:text-white/50">{t('morePosts', { count: choices.mediaIds.length - 1 })}</p>
        )}
      </div>
    );
  } else if (tab === 'comments') {
    header = <p className="py-2 text-center text-xs font-semibold">{t('comments')}</p>;
    body = (
      <div className="space-y-3 px-3 py-3">
        <div className="flex gap-2">
          <Avatar />
          <div className="min-w-0 text-[11px]">
            <p><span className="font-semibold">{t('follower')}</span> <span className="text-black/45 dark:text-white/50">{t('now')}</span></p>
            <p>{comment}</p>
            <p className="mt-0.5 text-[10px] text-black/45 dark:text-white/50">{t('reply')}</p>
          </div>
        </div>
        {replies[0] && (
          <div className="ml-8 flex gap-2">
            <Avatar size="size-5" />
            <div className="min-w-0 text-[11px]">
              <p><span className="font-semibold">{handle}</span> <span className="text-black/45 dark:text-white/50">{t('now')}</span></p>
              <p className="whitespace-pre-wrap break-words">{replies[0]}</p>
            </div>
          </div>
        )}
        {replies.length > 1 && <p className="ml-8 text-[10px] text-black/45 dark:text-white/50">{t('repliesRotate', { count: replies.length })}</p>}
      </div>
    );
    footer = <p className="mx-3 mb-2 rounded-full border border-black/15 px-3 dark:border-white/15 py-1.5 text-[11px] text-black/45 dark:text-white/45">{t('addComment')}</p>;
  } else {
    header = (
      <div className="flex items-center gap-2 px-3 py-2">
        <ArrowLeft className="size-4" aria-hidden />
        <Avatar />
        <span className="flex-1 truncate text-xs font-semibold">{handle}</span>
        <Phone className="size-4" aria-hidden />
        <Video className="size-4" aria-hidden />
      </div>
    );
    const steps: ReactNode[] = [];
    if (wizard === 'story_leads') {
      steps.push(me(comment, 'reply'), bot(v('email_prompt'), 'ask'), me(t('sampleEmail'), 'email'), bot(v('thanks'), 'thanks'));
    } else {
      steps.push(bot(v('message'), 'opening', v('opt_in_label')), me(v('opt_in_label'), 'tap'));
      if (wizard === 'comment_links') {
        if (choices.askEmail) steps.push(bot(v('email_prompt'), 'ask-email'), me(t('sampleEmail'), 'email'));
        if (choices.askFollow) steps.push(bot(v('follow_prompt'), 'ask-follow', v('followed_label')), me(v('followed_label'), 'followed'));
        steps.push(card(v('card_title'), [v('link_label'), ...choices.moreLinks.map((l) => l.label)], 'link'));
      } else {
        steps.push(bot(v('follow_prompt'), 'ask-follow', v('followed_label')), me(v('followed_label'), 'followed'),
          card(v('reward_title'), [v('reward_label')], 'reward'));
      }
    }
    body = <div className="space-y-2.5 px-3 py-3">{steps}</div>;
    footer = <p className="mx-3 mb-2 rounded-full bg-black/[0.05] px-3 dark:bg-white/10 py-1.5 text-[11px] text-black/45 dark:text-white/45">{t('message')}</p>;
  }

  return (
    <aside data-support-area="automation.guided-setup.preview" ref={asideRef} aria-label={t('title')} className="space-y-2">
      {/* Stacked under the form on narrower screens, the tabs stay right above the phone. */}
      <div className="lg:hidden"><WizardPreviewTabs wizard={wizard} tab={tab} onTab={onTab} /></div>
      {/* Beside the form (1024px and wider) the phone is sized to the window's height, so all of it shows from the top. */}
      <div className="mx-auto" style={scale !== 1 ? { width: WIZARD_PHONE_W * scale, height: WIZARD_PHONE_H * scale } : undefined}>
      <div style={scale !== 1 ? { transform: `scale(${scale})`, transformOrigin: 'top left', width: WIZARD_PHONE_W } : undefined}>
      <AndroidPhone label={t(tab)} header={header} footer={footer}>
        <div role="group" aria-label={t(tab)}>{body}</div>
      </AndroidPhone>
      </div>
      </div>
    </aside>
  );
}
