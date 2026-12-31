// Shapes and limits of the inbox rules and quiet messages (A04 238, 206, 224), shared by the server (inbox-rules.ts) and the
// settings screens. Pure: no I/O, safe to import from client components.
import type { FieldOp, RoutingConditions } from './routing-contract';

export const MAX_INBOX_RULES = 30;
export const MAX_INBOX_RULE_NAME = 120;
export const INBOX_RULE_RESULTS = ['label', 'ignore'] as const;
/** label: add label_id to the chat; ignore: keep the sender's chat closed and archived, without unread mark, alert or answer. */
export type InboxRuleResult = (typeof INBOX_RULE_RESULTS)[number];

export interface InboxRule {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  /** As in a routing rule, without website chat. */
  conditions: RoutingConditions;
  result: InboxRuleResult;
  label_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Comparisons that name a certain sender; "is set", "is not set" and "is not" would fit nearly everybody. */
export const NAMING_FIELD_OPS: readonly FieldOp[] = ['equals', 'contains', 'starts_with'];

/** Whether the conditions name senders (a tag, or a contact field with a value), which an 'ignore' rule needs. */
export const namesSenders = (conditions: RoutingConditions): boolean =>
  !!conditions.tags_any?.length || !!conditions.contact_fields?.some((field) => NAMING_FIELD_OPS.includes(field.op));

/** Kinds of Instagram messages without words that can stay quiet: a mention in a story, an emoji on a story, a shared post or reel. */
export const QUIET_MESSAGE_KINDS = ['story_mention', 'story_emoji', 'shared_post'] as const;
export type QuietMessageKind = (typeof QUIET_MESSAGE_KINDS)[number];
