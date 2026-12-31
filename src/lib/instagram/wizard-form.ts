// The Instagram quick-automation wizard form (Instagram › Quick automations):
// which boxes each guided setup shows, and which box a field refused by
// POST /api/instagram/wizards belongs to. Client-safe (no server imports).

import { followMaxTries } from '@/lib/flows/conditions';
import { withEndStep } from '@/lib/flows/end-steps';
import { IG_TRIGGER_LIMITS } from '@/lib/flows/types';
import { openToFill } from '@/lib/flows/to-fill';

export type WizardId = 'comment_links' | 'grow_followers' | 'story_leads';

/**
 * The boxes each wizard's form shows. `public_reply` is one box for the API's
 * `public_replies` list; `media_ids` is the post/reel picker; `more_links`
 * the extra link rows.
 */
export const WIZARD_FORM_FIELDS: Record<WizardId, readonly string[]> = {
  comment_links: ['media_ids', 'keywords', 'public_reply', 'message', 'opt_in_label', 'email_prompt', 'email_error', 'follow_prompt',
    'followed_label', 'follow_remember', 'follow_max_tries', 'card_title', 'link_label', 'link_url', 'more_links', 'follow_up_text', 'follow_up_hours'],
  grow_followers: ['media_ids', 'keywords', 'public_reply', 'message', 'opt_in_label', 'follow_prompt', 'followed_label', 'follow_remember', 'follow_max_tries', 'reward_title',
    'reward_label', 'reward_url'],
  story_leads: ['keywords', 'email_prompt', 'email_error', 'thanks'],
};

/**
 * The form box a refused API field is shown under, or null when the form has
 * no box for it (the body, the wizard, the post scope): the page then shows
 * the error as a toast instead of leaving the dialog silently unchanged.
 */
export function formFieldFor(wizard: WizardId, apiField: string): string | null {
  const box = apiField === 'public_replies' ? 'public_reply' : apiField;
  return WIZARD_FORM_FIELDS[wizard].includes(box) ? box : null;
}

/** What a refused field breaks (as POST /api/instagram/wizards reports it). */
export type FieldProblem = 'invalid' | 'keywords' | 'posts' | 'text' | 'button' | 'title' | 'url' | 'publicReply';

/** `caption_code`: the post made here that the automation is set up for (v3.3-e); only offered from that post. */
export type PostScope = 'specific' | 'any' | 'next' | 'caption_code';
export type LinkRow = { label: string; url: string };

/** Comment setups: everything beyond the plain text boxes. */
export interface CommentChoices {
  postScope: PostScope;
  mediaIds: string[];
  /** 'any' answers every comment; 'specific' needs at least one word. */
  words: 'specific' | 'any';
  replyOn: boolean;
  /** 1–3 public replies that rotate. */
  replies: string[];
  askEmail: boolean;
  askFollow: boolean;
  /** v3.3-b, under "Ask to follow": do not ask again for 30 days, and send the link anyway after this many tries (absent: never). */
  followRemember?: boolean;
  followMaxTries?: number;
  /** Up to 2 links after the first one. */
  moreLinks: LinkRow[];
  /** A reminder after the link, sent only when it was not opened (the link setup). */
  followUp: boolean;
  /** Hours before the reminder, 1–23. */
  followUpHours: number;
}

/** The follow-up's delay choices (hours, inside Instagram's 24-hour window); 22 is the default. */
export const FOLLOW_UP_HOURS = [1, 3, 6, 12, 22] as const;
export const DEFAULT_FOLLOW_UP_HOURS = 22;

/** "a, b ,c" → ["a","b","c"] */
export const keywordList = (value: string): string[] => value.split(',').map((k) => k.trim()).filter(Boolean);

const isCommentWizard = (wizard: WizardId) => wizard !== 'story_leads';

/**
 * The POST /api/instagram/wizards body for the form (pure, so the mapping is
 * unit-tested). Optional steps send their copy only while switched on.
 */
export function wizardBody(wizard: WizardId, values: Record<string, string>, choices: CommentChoices, reactions: boolean): Record<string, unknown> {
  const v = (name: string) => values[name] ?? '';
  if (wizard === 'story_leads') {
    return { wizard, keywords: keywordList(v('keywords')), reactions, email_prompt: v('email_prompt'), email_error: v('email_error'), thanks: v('thanks') };
  }
  const followOptions = { ...(choices.followRemember ? { follow_remember: true } : {}), ...(choices.followMaxTries !== undefined ? { follow_max_tries: choices.followMaxTries } : {}) };
  const common = {
    wizard,
    post_scope: choices.postScope,
    ...(choices.postScope === 'specific' ? { media_ids: choices.mediaIds } : {}),
    keywords: choices.words === 'specific' ? keywordList(v('keywords')) : [],
    public_replies: choices.replyOn ? choices.replies.map((r) => r.trim()).filter(Boolean) : [],
    message: v('message'),
    opt_in_label: v('opt_in_label'),
  };
  if (wizard === 'comment_links') {
    return {
      ...common,
      card_title: v('card_title'), link_label: v('link_label'), link_url: v('link_url'),
      more_links: choices.moreLinks.filter((l) => l.label.trim() || l.url.trim()),
      ask_email: choices.askEmail,
      ...(choices.askEmail ? { email_prompt: v('email_prompt'), email_error: v('email_error') } : {}),
      ask_follow: choices.askFollow,
      ...(choices.askFollow ? { follow_prompt: v('follow_prompt'), followed_label: v('followed_label'), ...followOptions } : {}),
      ask_follow_up: choices.followUp,
      ...(choices.followUp ? { follow_up_text: v('follow_up_text'), follow_up_hours: choices.followUpHours } : {}),
    };
  }
  return {
    ...common, follow_prompt: v('follow_prompt'), followed_label: v('followed_label'), ...followOptions, reward_title: v('reward_title'),
    reward_label: v('reward_label'), reward_url: v('reward_url'),
  };
}

/** A problem the form can see before sending (the server checks again), or null. */
export function wizardFormProblem(wizard: WizardId, values: Record<string, string>, choices: CommentChoices): { field: string; problem: FieldProblem } | null {
  if (!isCommentWizard(wizard)) return null;
  if (choices.postScope === 'specific' && choices.mediaIds.length === 0) return { field: 'media_ids', problem: 'posts' };
  if (choices.words === 'specific' && keywordList(values.keywords ?? '').length === 0) return { field: 'keywords', problem: 'keywords' };
  return null;
}

/**
 * The username the preview shows: the account the posts are picked from, or
 * the only account. With two or more accounts and no posts picker (story
 * leads), none: the caller shows "your account".
 */
export function previewHandle(accounts: { id: string; username?: string | null }[], postsAccount: string | null): string | null {
  const account = accounts.length === 1 ? accounts[0]
    : postsAccount ? accounts.find((a) => a.id === postsAccount) : undefined;
  return account?.username ?? null;
}

/** A flow as GET /api/flows/:id returns it (only what the read-back looks at). */
export interface WizardFlowSource {
  trigger_type: string;
  trigger_config: unknown;
  extra_triggers?: unknown;
  channel_scope?: string | null;
  fallback_policy?: unknown;
}
export interface WizardNodeSource {
  node_key: string;
  node_type: string;
  config: unknown;
}

/** A flow's answers read back into the guided setup's form. */
export interface WizardAnswers {
  wizard: WizardId;
  /** Only the boxes the flow holds; the page lays them over the setup's defaults. */
  values: Record<string, string>;
  choices: CommentChoices;
  reactions: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): value is string => typeof value === 'string';
/** Every key of `obj` is one of `keys`, so nothing the form can't show would be dropped. */
const onlyKeys = (obj: Obj, keys: readonly string[]) => Object.keys(obj).every((k) => keys.includes(k) || obj[k] === undefined);
const strList = (value: unknown, max: number): string[] | null =>
  value === undefined ? [] : Array.isArray(value) && value.length <= max && value.every(str) ? value : null;
/** Keywords the form's comma-separated box can carry back unchanged. */
const formKeywords = (value: unknown): string[] | null => {
  const list = strList(value, 50);
  return list && list.every((k) => k.trim() && !k.includes(',')) ? list : null;
};

/**
 * The answers behind a flow that has exactly the shape a guided setup (or the
 * Instagram starter template with the same graph) builds, or null when it has
 * anything the form can't show: another step, a changed link between steps,
 * an extra setting on a step or on the trigger, a second trigger. Null opens
 * the flow builder as before, so nothing is ever dropped on the way.
 *
 * The inverse of `wizardBody` → buildWizardFlow (src/lib/instagram/wizards.ts),
 * over the graphs in src/lib/flows/templates.ts (commentLinkNodes,
 * followGateNodes, emailLeadNodes).
 */
export function wizardAnswersFromFlow(flow: WizardFlowSource, nodes: readonly WizardNodeSource[]): WizardAnswers | null {
  if (flow.channel_scope !== 'instagram') return null;
  if (Array.isArray(flow.extra_triggers) ? flow.extra_triggers.length > 0 : flow.extra_triggers != null) return null;
  if (!isObj(flow.trigger_config)) return null;
  // A setting that a flow file could not bring over is shown in the flow builder only (A06); one of the trigger or a step is an extra key below.
  if (openToFill(flow.fallback_policy).length > 0) return null;
  const byKey = new Map<string, WizardNodeSource>();
  // A setup saved without its End step (the End step is optional) reads back as the shape it was built with.
  for (const n of withEndStep(nodes)) {
    if (byKey.has(n.node_key) || !isObj(n.config)) return null;
    byKey.set(n.node_key, n);
  }
  /** The step's config when it has this type and only these settings. */
  const step = (key: string, type: string, keys: readonly string[]): Obj | null => {
    const n = byKey.get(key);
    return n && n.node_type === type && isObj(n.config) && onlyKeys(n.config, keys) ? n.config : null;
  };
  const exactSteps = (keys: string[]) => byKey.size === keys.length && keys.every((k) => byKey.has(k));
  const startsAt = (first: string) => step('start', 'start', ['next_node_key'])?.next_node_key === first;
  const ends = () => { const end = step('end', 'end', []); return !!end; };
  const emailAsk = (next: string): { prompt: string; error: string } | null => {
    const ask = step('ask_email', 'collect_input', ['prompt_text', 'var_key', 'next_node_key', 'validation', 'max_attempts', 'error_text']);
    const save = step('save_email', 'set_attribute', ['target', 'key', 'value', 'next_node_key']);
    if (!ask || !save || !str(ask.prompt_text) || ask.var_key !== 'email' || ask.next_node_key !== 'save_email' ||
      ask.validation !== 'email' || ask.max_attempts !== 3 || !str(ask.error_text)) return null;
    if (save.target !== 'contact_field' || save.key !== 'email' || save.value !== '{{vars.email}}' || save.next_node_key !== next) return null;
    return { prompt: ask.prompt_text, error: ask.error_text };
  };
  const followGate = (pass: string): { prompt: string; followed: string; options: Pick<CommentChoices, 'followRemember' | 'followMaxTries'> } | null => {
    const check = step('check_follow', 'condition', ['subject', 'subject_key', 'operator', 'value', 'true_next', 'false_next', 'follow_remember', 'follow_max_tries']);
    const askFollow = step('ask_follow', 'send_buttons', ['text', 'buttons']);
    if (!check || !askFollow || check.subject !== 'ig_profile' || check.subject_key !== 'follows_business' || check.operator !== 'equals' ||
      check.value !== 'true' || check.true_next !== pass || check.false_next !== 'ask_follow') return null;
    const { follow_remember: remember, follow_max_tries: tries } = check;
    if ((remember !== undefined && typeof remember !== 'boolean') || (tries !== undefined && followMaxTries(check) === null)) return null;
    const buttons = askFollow.buttons;
    if (!str(askFollow.text) || !Array.isArray(buttons) || buttons.length !== 1 || !isObj(buttons[0])) return null;
    const b = buttons[0];
    if (!onlyKeys(b, ['reply_id', 'title', 'next_node_key']) || b.reply_id !== 'followed' || !str(b.title) || b.next_node_key !== 'check_follow') return null;
    return { prompt: askFollow.text, followed: b.title,
      options: { ...(remember ? { followRemember: true } : {}), ...(tries !== undefined ? { followMaxTries: tries as number } : {}) } };
  };
  /** A link card's title and 1–`max` link buttons; `next` is the step after it (the follow-up's wait, with tracked clicks). */
  const linkCard = (key: string, max: number, next = 'end'): { title: string; links: LinkRow[] } | null => {
    const tracked = next !== 'end';
    const cfg = step(key, 'send_card', tracked ? ['card', 'track_clicks', 'next_node_key'] : ['card', 'next_node_key']);
    if (!cfg || cfg.next_node_key !== next || (tracked && cfg.track_clicks !== true) || !isObj(cfg.card) ||
      !onlyKeys(cfg.card, ['title', 'buttons']) || !str(cfg.card.title)) return null;
    const buttons = cfg.card.buttons;
    if (!Array.isArray(buttons) || buttons.length < 1 || buttons.length > max) return null;
    const links: LinkRow[] = [];
    for (const b of buttons) {
      if (!isObj(b) || !onlyKeys(b, ['type', 'title', 'url']) || b.type !== 'web_url' || !str(b.title) || !str(b.url)) return null;
      links.push({ label: b.title, url: b.url });
    }
    return { title: cfg.card.title, links };
  };

  /** The wait after the link, the "opened it?" check and the reminder (commentLinkNodes' followUp). */
  const linkFollowUp = (): { text: string; hours: number } | null => {
    const wait = step('wait', 'smart_delay', ['mode', 'amount', 'unit', 'next_node_key']);
    const clicked = step('clicked', 'condition', ['subject', 'subject_key', 'operator', 'value', 'true_next', 'false_next']);
    const reminder = step('reminder', 'send_message', ['text', 'next_node_key']);
    if (!wait || wait.mode !== 'duration' || wait.unit !== 'hours' || wait.next_node_key !== 'clicked' || typeof wait.amount !== 'number' ||
      !Number.isInteger(wait.amount) || wait.amount < 1 || wait.amount > 23) return null;
    if (!clicked || clicked.subject !== 'link_click' || clicked.subject_key !== 'link' || clicked.operator !== 'equals' || clicked.value !== 'true' ||
      clicked.true_next !== 'end' || clicked.false_next !== 'reminder') return null;
    if (!reminder || !str(reminder.text) || reminder.next_node_key !== 'end') return null;
    return { text: reminder.text, hours: wait.amount };
  };

  if (flow.trigger_type === 'ig_story_reply') {
    const trig = flow.trigger_config;
    if (!onlyKeys(trig, ['keywords', 'match_mode', 'reactions'])) return null;
    const keywords = formKeywords(trig.keywords);
    if (!keywords || (keywords.length > 0 && trig.match_mode !== 'contains') || (trig.reactions !== undefined && typeof trig.reactions !== 'boolean')) return null;
    if (!exactSteps(['start', 'ask_email', 'save_email', 'thanks', 'end']) || !startsAt('ask_email') || !ends()) return null;
    const email = emailAsk('thanks');
    const thanks = step('thanks', 'send_message', ['text', 'next_node_key']);
    if (!email || !thanks || !str(thanks.text) || thanks.next_node_key !== 'end') return null;
    return {
      wizard: 'story_leads',
      values: { keywords: keywords.join(', '), email_prompt: email.prompt, email_error: email.error, thanks: thanks.text },
      choices: {
        postScope: 'any', mediaIds: [], words: 'any', replyOn: false, replies: [], askEmail: false, askFollow: false, moreLinks: [],
        followUp: false, followUpHours: DEFAULT_FOLLOW_UP_HOURS,
      },
      reactions: trig.reactions === true,
    };
  }

  if (flow.trigger_type !== 'ig_comment') return null;
  const trig = flow.trigger_config;
  if (!onlyKeys(trig, ['post_scope', 'media_ids', 'next_after', 'resolved_media_id', 'include_keywords', 'include_mode', 'public_replies'])) return null;
  const keywords = formKeywords(trig.include_keywords);
  const replies = strList(trig.public_replies, IG_TRIGGER_LIMITS.publicRepliesV2);
  if (!keywords || !replies || (keywords.length > 0 && trig.include_mode !== 'contains')) return null;
  let postScope: PostScope;
  let mediaIds: string[] = [];
  if (trig.post_scope === 'any') postScope = 'any';
  else if (trig.post_scope === 'specific') {
    const ids = strList(trig.media_ids, 50);
    if (!ids || ids.length === 0) return null;
    postScope = 'specific';
    mediaIds = ids;
  } else if (trig.post_scope === 'next') {
    // Once the next post is known, it is that post; before, it stays "the next post".
    if (str(trig.resolved_media_id)) { postScope = 'specific'; mediaIds = [trig.resolved_media_id]; }
    else postScope = 'next';
  } else return null;

  const opening = step('opening', 'ig_private_reply', ['text', 'opt_in_label', 'next_node_key']);
  if (!opening || !str(opening.text) || !str(opening.opt_in_label) || !startsAt('opening') || !ends()) return null;
  const choices: CommentChoices = {
    postScope, mediaIds, words: keywords.length ? 'specific' : 'any', replyOn: replies.length > 0, replies,
    askEmail: false, askFollow: false, moreLinks: [], followUp: false, followUpHours: DEFAULT_FOLLOW_UP_HOURS,
  };
  const common = { keywords: keywords.join(', '), message: opening.text, opt_in_label: opening.opt_in_label };

  if (byKey.has('reward')) {
    if (!exactSteps(['start', 'opening', 'check_follow', 'ask_follow', 'reward', 'end']) || opening.next_node_key !== 'check_follow') return null;
    const follow = followGate('reward');
    const reward = linkCard('reward', 1);
    if (!follow || !reward) return null;
    return {
      wizard: 'grow_followers',
      values: {
        ...common, follow_prompt: follow.prompt, followed_label: follow.followed, reward_title: reward.title,
        reward_label: reward.links[0].label, reward_url: reward.links[0].url,
      },
      choices: { ...choices, ...follow.options },
      reactions: false,
    };
  }

  const hasEmail = byKey.has('ask_email');
  const hasFollow = byKey.has('check_follow');
  const hasFollowUp = byKey.has('reminder');
  const steps = ['start', 'opening', ...(hasEmail ? ['ask_email', 'save_email'] : []), ...(hasFollow ? ['check_follow', 'ask_follow'] : []), 'link',
    ...(hasFollowUp ? ['wait', 'clicked', 'reminder'] : []), 'end'];
  const afterEmail = hasFollow ? 'check_follow' : 'link';
  if (!exactSteps(steps) || opening.next_node_key !== (hasEmail ? 'ask_email' : afterEmail)) return null;
  const email = hasEmail ? emailAsk(afterEmail) : null;
  const follow = hasFollow ? followGate('link') : null;
  const card = linkCard('link', 3, hasFollowUp ? 'wait' : 'end');
  const followUp = hasFollowUp ? linkFollowUp() : null;
  if ((hasEmail && !email) || (hasFollow && !follow) || !card || (hasFollowUp && !followUp)) return null;
  const [first, ...more] = card.links;
  return {
    wizard: 'comment_links',
    values: {
      ...common, card_title: card.title, link_label: first.label, link_url: first.url,
      ...(email ? { email_prompt: email.prompt, email_error: email.error } : {}),
      ...(follow ? { follow_prompt: follow.prompt, followed_label: follow.followed } : {}),
      ...(followUp ? { follow_up_text: followUp.text } : {}),
    },
    choices: { ...choices, askEmail: hasEmail, askFollow: hasFollow, ...follow?.options, moreLinks: more, ...(followUp ? { followUp: true, followUpHours: followUp.hours } : {}) },
    reactions: false,
  };
}
