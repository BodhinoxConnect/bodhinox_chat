import type { LeadTemperature } from '@/lib/ai/assess/temperature';

/**
 * Routing rule shapes and limits shared by the server (src/lib/inbox/routing.ts)
 * and the settings UI. Pure: no I/O, safe to import from client components.
 */

export const MAX_ROUTING_RULES = 50;
export const MAX_RULE_NAME = 120;
export const MAX_TAG_CONDITIONS = 20;
export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 60;
export const MAX_ROUND_ROBIN_MEMBERS = 50;
export const MAX_REASSIGN_MINUTES = 10080;

export interface RoutingConditions {
  /** Matches when the contact has any of these tags. */
  tags_any?: string[];
  /** Matches when the customer's message contains any of these (case-insensitive). */
  keywords_any?: string[];
  /** Matches conversations on this WhatsApp number (whatsapp_config.id). */
  whatsapp_config_id?: string;
  /** Matches conversations on this channel (Phase 11; 'webchat' from v1.2-w2, accepted only while WEBCHAT_ENABLED is on; 'messenger' from v2.3-f, with MESSENGER_ENABLED); absent matches every channel. */
  channel?: 'whatsapp' | 'instagram' | 'webchat' | 'messenger';
  /** Matches web chats on this website widget (web_widgets.id, v1.2-w7); only together with channel 'webchat'. */
  web_widget_id?: string;
  /** true: only inside working hours; false: only outside them. */
  within_working_hours?: boolean;
  /** Matches when every one of these holds for the contact (v3.0-d; accepted and matched only while ROUTING_V2_ENABLED is on). */
  contact_fields?: ContactFieldCondition[];
  /** Matches when the contact's newest lead score has this temperature (v3.4-a; accepted and matched only while ROUTING_V2_ENABLED and AI_HOT_LEADS_ENABLED are on). */
  lead_temperature?: LeadTemperature;
}

// v3.0-d: conditions on the contact's own fields and the workspace's custom fields.
export const MAX_FIELD_CONDITIONS = 5;
export const MAX_FIELD_VALUE = 120;
export const CONTACT_FIELD_KEYS = ['name', 'email', 'company', 'city', 'phone'] as const;
export type ContactFieldKey = (typeof CONTACT_FIELD_KEYS)[number];
export const FIELD_OPS = ['equals', 'not_equals', 'contains', 'starts_with', 'is_set', 'is_not_set'] as const;
export type FieldOp = (typeof FIELD_OPS)[number];
/** value is absent for is_set and is_not_set; a phone value is digits only. */
export type ContactFieldCondition = ({ field: ContactFieldKey } | { custom_field_id: string }) & { op: FieldOp; value?: string };

export type AssignTo =
  | { mode: 'member'; user_id: string }
  | { mode: 'round_robin'; user_ids: string[] }
  /** Round robin over the team's members at routing time (src/lib/teams/teams.ts). */
  | { mode: 'team'; team_id: string };

/** The fixed projection the routes return (never the round-robin cursor). */
export interface RoutingRule {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  conditions: RoutingConditions;
  assign_to: AssignTo;
  reassign_after_minutes: number | null;
  created_at: string;
  updated_at: string;
}

export interface RoutingRuleInput {
  name: string;
  enabled: boolean;
  conditions: RoutingConditions;
  /** Set by the server from `conditions.lead_temperature: null` in an update: the only way to take that condition off a stored rule. */
  lead_removed?: true;
  assign_to: AssignTo;
  reassign_after_minutes: number | null;
}
