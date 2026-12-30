/**
 * Automation › Keywords: every keyword that starts a flow or a rule, one row each, as ManyChat
 * lists them. Pure: no React and no I/O. Read from the same rows the Automation list loads.
 *
 * A keyword "clashes" when another live flow or rule on the same channel listens for the same
 * word in the same place (a DM, a comment, a story reply or a Live comment): one message would
 * then start more than one automation.
 */

import type { Channel } from '@/types';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import type { AutomationItem } from './automation-items';

/** Where the word is listened for. */
export type KeywordPlace = 'dm' | 'comment' | 'story' | 'live';
/** How the word is matched (a rule knows is / whole word / contains; a flow more). */
export type KeywordMatch = 'exact' | 'contains' | 'word' | 'starts_with' | 'not_contains' | 'exclude' | 'also';

export interface KeywordRow {
  /** Unique per row. */
  key: string;
  keyword: string;
  match: KeywordMatch;
  place: KeywordPlace;
  channel: Channel;
  item: AutomationItem;
  /** The flow or rule is live (a draft or stopped one does not answer yet). */
  live: boolean;
  /** Other live automations listening for the same word in the same place on the same channel. */
  clashes: AutomationItem[];
}

const words = (value: unknown): string[] =>
  (Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : []);

const MATCHES: readonly string[] = ['exact', 'contains', 'word', 'starts_with', 'not_contains'];
const matchOf = (value: unknown): KeywordMatch =>
  (typeof value === 'string' && MATCHES.includes(value) ? value : 'contains') as KeywordMatch;

/** Whether the word alone can start the automation; only such words clash. */
const starts = (row: { match: KeywordMatch }): boolean => row.match !== 'exclude' && row.match !== 'not_contains' && row.match !== 'also';

type Raw = Omit<KeywordRow, 'key' | 'clashes' | 'live' | 'item' | 'channel'>;

/** A flow trigger's keywords, by place. Regex, intent and wordless triggers list nothing. */
function flowKeywords(type: string, cfg: Record<string, unknown>): Raw[] {
  switch (type) {
    case 'keyword':
      if (cfg.match_type === 'regex' || cfg.match_type === 'intent') return [];
      return words(cfg.keywords).map((keyword) => ({ keyword, match: matchOf(cfg.match_type), place: 'dm' }));
    case 'ig_comment': {
      const first = words(cfg.include_keywords);
      const secondMode = matchOf(cfg.include_mode) === 'contains' ? 'contains' as const : 'word' as const;
      return [
        ...first.map((keyword) => ({ keyword, match: matchOf(cfg.include_mode), place: 'comment' as const })),
        // v3.3-a: the second list. Beside a first list its words start nothing on their own, so they never clash.
        ...words(cfg.include_keywords_2).map((keyword) => ({ keyword, match: first.length ? 'also' as const : secondMode, place: 'comment' as const })),
        ...words(cfg.exclude_keywords).map((keyword) => ({ keyword, match: 'exclude' as const, place: 'comment' as const })),
      ];
    }
    case 'ig_story_reply':
      return words(cfg.keywords).map((keyword) => ({ keyword, match: 'contains', place: 'story' }));
    case 'ig_live_comment':
      return words(cfg.keywords).map((keyword) => ({ keyword, match: 'contains', place: 'live' }));
    default:
      return [];
  }
}

/** Every keyword row, keywords A→Z. Archived flows are left out. */
export function keywordRows(items: readonly AutomationItem[]): KeywordRow[] {
  const rows: Omit<KeywordRow, 'clashes'>[] = [];
  for (const item of items) {
    if (item.status === 'archived') continue;
    const channels: Channel[] = item.channel === 'any' ? ['whatsapp', 'instagram'] : [item.channel];
    const live = item.status === 'active';
    const raws: Raw[] = [];
    if (item.flow) {
      for (const trigger of effectiveTriggers(item.flow)) {
        raws.push(...flowKeywords(trigger.trigger_type, trigger.config as Record<string, unknown>));
      }
    } else if (item.rule && item.rule.trigger_type === 'keyword_match') {
      const cfg = item.rule.trigger_config ?? {};
      raws.push(...words(cfg.keywords).map((keyword) => ({ keyword, match: matchOf(cfg.match_type), place: 'dm' as const })));
    }
    for (const channel of channels) {
      raws.forEach((raw, i) => rows.push({ ...raw, key: `${item.key}:${channel}:${i}`, channel, item, live }));
    }
  }
  const norm = (row: Omit<KeywordRow, 'clashes'>) => `${row.channel}|${row.place}|${row.keyword.toLowerCase()}`;
  const groups = new Map<string, Omit<KeywordRow, 'clashes'>[]>();
  for (const row of rows) {
    if (!starts(row) || !row.live) continue;
    const list = groups.get(norm(row)) ?? [];
    list.push(row);
    groups.set(norm(row), list);
  }
  return rows
    .map((row) => {
      const peers = row.live && starts(row) ? groups.get(norm(row)) ?? [] : [];
      const clashes = [...new Map(peers.filter((p) => p.item.key !== row.item.key).map((p) => [p.item.key, p.item])).values()];
      return { ...row, clashes };
    })
    .sort((a, b) => a.keyword.localeCompare(b.keyword, undefined, { sensitivity: 'base' }) || a.key.localeCompare(b.key));
}
