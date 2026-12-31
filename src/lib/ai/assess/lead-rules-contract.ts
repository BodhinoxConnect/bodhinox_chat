// Limits and shapes of the workspace's scoring rules (v3.4-a), shared by the server and the settings screen. Pure.

export const MAX_LEAD_RULES = 5;
export const MIN_LEAD_RULE_TEXT = 3;
export const MAX_LEAD_RULE_TEXT = 120;
/** One rule adds or takes away at most this many points, never 0. */
export const MAX_LEAD_RULE_POINTS = 20;
/** All rules together move the score by at most this much, up or down. */
export const MAX_LEAD_RULES_EFFECT = 30;

export interface LeadRule {
  /** One plain sentence, for example "mentions a budget". */
  text: string;
  points: number;
  enabled: boolean;
}
