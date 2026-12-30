'use client';

/**
 * What starts an automation, as a short sentence with chips: "Message contains
 * [price] [menu]", "Someone comments on [any post] with [link]". Flows, rules
 * and sequences each get one sentence per trigger; triggers without a sentence
 * of their own (the order and appointment events, most rule triggers) use
 * their short label. `triggerSentence` is pure and tested on its own.
 */

import { useTranslations } from 'next-intl';
import { daysBeforeOf } from '@/lib/flows/date-days-before';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { isKnownTrigger } from '@/lib/automations/trigger-meta';
import { cn } from '@/lib/utils';
import type { AutomationItem } from './automation-items';

export type WhenKey =
  | 'keyword' | 'keywordNot' | 'keywordNone' | 'regex' | 'templateReply' | 'firstInbound' | 'defaultReply'
  | 'outsideHours' | 'contactCreated' | 'tagAdded' | 'orderReceived' | 'adClick' | 'igComment' | 'igStoryReply'
  | 'igStoryMention' | 'igLiveComment' | 'igRef' | 'igShareToStory' | 'igSharedPost' | 'manual' | 'sequence'
  // P3 row 10c: the Rules-into-Flows triggers.
  | 'tagRemoved' | 'fieldChanged' | 'conversationAssigned' | 'contactDate' | 'messageReceived' | 'buttonReply' | 'schedule';

/** A chip: a word from the trigger, or a counted phrase ("2 posts"). */
export type Chip = { text: string } | { key: 'anyPost' | 'nextPost' | 'anyAd' | 'posts' | 'ads' | 'messages' | 'daysBefore'; count?: number }
  // v2.4-d: the post with a caption code.
  | { key: 'captionCode'; code: string };

export interface Sentence {
  /** The sentence's start; null uses the trigger type's short label. */
  when: WhenKey | null;
  /** The trigger type (flow, rule) the label fallback names. */
  type: string;
  /** Chips right after the sentence start (keywords, refs, a template, the posts). */
  chips: Chip[];
  /** Words after "with" (the keywords of a comment or story trigger). */
  words: string[];
  /** v3.3-a: the second list of a comment trigger, one of which is needed as well. */
  also?: string[];
}

const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim()) : [];

const FIXED: Record<string, WhenKey> = {
  first_inbound_message: 'firstInbound', default_reply: 'defaultReply', outside_hours: 'outsideHours',
  contact_created: 'contactCreated', new_contact_created: 'contactCreated', tag_added: 'tagAdded',
  order_received: 'orderReceived', ig_story_mention: 'igStoryMention', ig_share_to_story: 'igShareToStory', ig_shared_post: 'igSharedPost', manual: 'manual',
  tag_removed: 'tagRemoved', field_changed: 'fieldChanged', conversation_assigned: 'conversationAssigned',
  contact_date: 'contactDate', message_received: 'messageReceived',
};

/** One trigger (a flow's, or a rule's type and config) as a sentence. */
export function triggerSentence(type: string, config: Record<string, unknown> | null | undefined): Sentence {
  const cfg = config ?? {};
  const base = { type, chips: [] as Chip[], words: [] as string[] };
  if (type === 'keyword' || type === 'keyword_match') {
    if (cfg.match_type === 'regex') return { ...base, when: 'regex' };
    const words = list(cfg.keywords);
    if (!words.length) return { ...base, when: 'keywordNone' };
    return { ...base, when: cfg.match_type === 'not_contains' ? 'keywordNot' : 'keyword', chips: words.map((text) => ({ text })) };
  }
  if (type === 'template_reply') {
    const name = typeof cfg.template_name === 'string' ? cfg.template_name.trim() : '';
    return { ...base, when: 'templateReply', chips: name ? [{ text: name }] : [] };
  }
  if (type === 'ad_click') {
    const ads = Array.isArray(cfg.ad_ids) ? cfg.ad_ids.length : 0;
    return { ...base, when: 'adClick', chips: ads ? [{ key: 'ads', count: ads }] : [] };
  }
  if (type === 'ig_comment') {
    const posts = cfg.post_scope === 'specific' && Array.isArray(cfg.media_ids) ? cfg.media_ids.length : 0;
    const scope: Chip = cfg.any_ad === true ? { key: 'anyAd' }
      : cfg.post_scope === 'next' ? { key: 'nextPost' }
        : cfg.post_scope === 'caption_code' && typeof cfg.caption_code === 'string' ? { key: 'captionCode', code: `#${cfg.caption_code}` }
          : posts ? { key: 'posts', count: posts } : { key: 'anyPost' };
    const words = list(cfg.include_keywords ?? cfg.keywords), second = list(cfg.include_keywords_2);
    // Without a first list the second one is the only one.
    return { ...base, when: 'igComment', chips: [scope], words: words.length ? words : second, ...(words.length && second.length ? { also: second } : {}) };
  }
  if (type === 'ig_story_reply') return { ...base, when: 'igStoryReply', words: list(cfg.keywords) };
  if (type === 'ig_live_comment') return { ...base, when: 'igLiveComment', words: list(cfg.keywords) };
  if (type === 'button_reply') return { ...base, when: 'buttonReply', chips: list(cfg.reply_ids).map((text) => ({ text })) };
  if (type === 'schedule') {
    const cron = typeof cfg.schedule === 'string' ? cfg.schedule.trim() : '';
    return { ...base, when: 'schedule', chips: cron ? [{ text: cron }] : [] };
  }
  // Backlog 73: so "a week before" and "on the day" look different in the list.
  if (type === 'contact_date') {
    const days = daysBeforeOf(cfg);
    return { ...base, when: 'contactDate', chips: days ? [{ key: 'daysBefore', count: days }] : [] };
  }
  // left-c: chosen posts; any post needs no chip.
  if (type === 'ig_shared_post' && Array.isArray(cfg.media_ids) && cfg.media_ids.length)
    return { ...base, when: 'igSharedPost', chips: [{ key: 'posts', count: cfg.media_ids.length }] };
  if (type === 'ig_ref') return { ...base, when: 'igRef', chips: list(cfg.refs).map((text) => ({ text })) };
  return { ...base, when: FIXED[type] ?? null };
}

/** Every sentence for a row: one per flow trigger, the rule's trigger, or the sequence's messages. */
export function itemSentences(item: AutomationItem): Sentence[] {
  if (item.flow) return effectiveTriggers(item.flow).map((t) => triggerSentence(t.trigger_type, t.config as Record<string, unknown>));
  if (item.rule) return [triggerSentence(item.rule.trigger_type, item.rule.trigger_config ?? {})];
  return [{ when: 'sequence', type: 'sequence', chips: [{ key: 'messages', count: item.sequence?.messages ?? 0 }], words: [] }];
}

/** At most this many chips show; the rest fold into "+N". */
export const MAX_CHIPS = 3;

function ChipView({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex max-w-[10rem] shrink-0 items-center truncate rounded-md bg-muted px-1.5 py-px text-xs font-medium text-foreground">
      {children}
    </span>
  );
}

/** One sentence: its words, then up to MAX_CHIPS chips. */
export function TriggerSentence({ sentence, className }: { sentence: Sentence; className?: string }) {
  const t = useTranslations('AutomationList.when');
  const tRow = useTranslations('Flows.listRow');
  const tRules = useTranslations('Automations.builder.triggers');
  const lead = sentence.when
    ? t(sentence.when)
    : tRow.has(`triggerTypes.${sentence.type}`) ? tRow(`triggerTypes.${sentence.type}`)
      : isKnownTrigger(sentence.type) ? tRules(`${sentence.type}.label`) : sentence.type;
  const chipText = (chip: Chip) => ('text' in chip ? chip.text
    : chip.key === 'captionCode' ? t('captionCode', { code: chip.code }) : t(chip.key, { count: chip.count ?? 0 }));
  const chips = sentence.chips.map(chipText), also = sentence.also ?? [];
  const all = [...chips, ...sentence.words, ...also];
  // A second list always shows its first word, so "+N" never hides that two words are needed.
  const shown = [...chips, ...sentence.words].slice(0, also.length ? MAX_CHIPS - 1 : MAX_CHIPS);
  const firstWord = sentence.chips.length;
  const title = [lead, ...chips, ...sentence.words, ...(also.length ? ['&', ...also] : [])].join(' ');
  return (
    <span className={cn('flex min-w-0 flex-wrap items-center gap-1', className)} title={title}>
      {/* A long lead ("Someone messages for the first time") wraps inside its column, not over the next. */}
      <span className="min-w-0">{lead}</span>
      {shown.map((text, i) => (
        <span key={i} className="contents">
          {i === firstWord && sentence.words.length > 0 && <span className="shrink-0">{t('withWords')}</span>}
          <ChipView>{text}</ChipView>
        </span>
      ))}
      {also.length > 0 && <span className="inline-flex min-w-0 items-center gap-1"><span>&amp;</span><ChipView>{also[0]}</ChipView></span>}
      {all.length > MAX_CHIPS && <span className="shrink-0 text-xs">{t('more', { count: all.length - MAX_CHIPS })}</span>}
    </span>
  );
}
