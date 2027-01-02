// What the broadcast wizard starts with when it opens from Duplicate or from a
// draft's Edit (?from=<id>): the campaign's name, channel, message, variable
// mappings, fixed send values and audience. Pure; unit-tested.
import type { AudienceConfig } from '@/lib/broadcast-audience';
import { storedInstagramContent } from '@/lib/broadcasts/instagram-content-flag';
import { audienceLimitsOf } from '@/lib/broadcasts/audience-limits-flag';
import type { AbHoldoutChoice, VariableMapping } from '@/lib/broadcast-create';
import {
  CAMPAIGN_SEND_EXTRAS_KEY,
  storedCampaignSendExtras,
  type CampaignSendExtras,
} from '@/lib/whatsapp/template-send-params';

export interface WizardPrefill {
  name: string;
  channel: 'whatsapp' | 'instagram';
  text: string;
  /** Backlog 69: the saved message or flow of a copied Instagram campaign; as it is now, not as it was sent. */
  content: { type: 'template' | 'flow'; id: string } | null;
  templateName: string | null;
  templateLanguage: string | null;
  variables: Record<string, VariableMapping>;
  sendExtras: CampaignSendExtras;
  audience: AudienceConfig;
}

interface SourceRow {
  name: string;
  channel?: string | null;
  message_text?: string | null;
  template_name?: string | null;
  template_language?: string | null;
  template_variables?: Record<string, unknown> | null;
  audience_filter?: Record<string, unknown> | null;
}

const MAPPING_TYPES = new Set(['static', 'field', 'custom_field', 'csv_column']);
const AUDIENCE_TYPES = new Set(['all', 'tags', 'custom_field', 'segment', 'list']);
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

/**
 * `copyName` names the copy ("X copy"); omitted, the name is kept (editing a
 * draft). A CSV audience is not stored, so it starts as "All contacts" and
 * CSV-column variables are dropped (the user maps them again).
 */
export function prefillFromBroadcast(row: SourceRow, copyName?: (name: string) => string): WizardPrefill {
  const raw = row.template_variables ?? {};
  const af = row.audience_filter ?? {};
  const csv = af.type === 'csv';
  const variables: Record<string, VariableMapping> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === CAMPAIGN_SEND_EXTRAS_KEY || !value || typeof value !== 'object') continue;
    const m = value as { type?: unknown; value?: unknown; fallback?: unknown };
    if (typeof m.type !== 'string' || !MAPPING_TYPES.has(m.type) || typeof m.value !== 'string') continue;
    if (csv && m.type === 'csv_column') continue;
    variables[key] = {
      type: m.type as VariableMapping['type'], value: m.value,
      ...(typeof m.fallback === 'string' && m.type !== 'static' ? { fallback: m.fallback } : {}),
    };
  }
  const type = typeof af.type === 'string' && AUDIENCE_TYPES.has(af.type) ? (af.type as AudienceConfig['type']) : 'all';
  const custom = af.customField as AudienceConfig['customField'] | undefined;
  const audience: AudienceConfig = {
    type,
    ...(type === 'tags' ? { tagIds: ids(af.tagIds) } : {}),
    ...(type === 'segment' && typeof af.segmentId === 'string' ? { segmentId: af.segmentId } : {}),
    ...(type === 'list' && typeof af.listId === 'string' ? { listId: af.listId } : {}),
    ...(type === 'custom_field' && custom ? { customField: custom } : {}),
    ...(ids(af.excludeTagIds)?.length ? { excludeTagIds: ids(af.excludeTagIds) } : {}),
    // Also when their switch is off now: the wizard says so, instead of the copy going to more people.
    ...audienceLimitsOf(af),
  };
  const instagram = row.channel === 'instagram';
  const content = instagram ? storedInstagramContent(raw) : null;
  return {
    name: copyName ? copyName(row.name) : row.name,
    channel: instagram ? 'instagram' : 'whatsapp',
    text: instagram ? row.message_text ?? '' : '',
    content: !content ? null : content.kind === 'flow' ? { type: 'flow', id: content.flow_id } : { type: 'template', id: content.template_id },
    templateName: instagram ? null : row.template_name || null,
    templateLanguage: instagram ? null : row.template_language || null,
    variables: instagram ? {} : variables,
    sendExtras: instagram ? {} : storedCampaignSendExtras(raw[CAMPAIGN_SEND_EXTRAS_KEY]),
    audience,
  };
}

const HOLDOUT_METRICS: readonly string[] = ['read', 'click', 'reply'];
const within = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

/**
 * Version B of a duplicated A/B campaign, from its stored version, with the same rules as version A. `row` is the
 * campaign itself. A hold-out outside what the wizard accepts is left off.
 */
export function prefillVersionB(
  row: SourceRow,
  version: StoredVersion,
  holdout: { percent: number; metric: string; wait_hours: number } | null,
): Pick<WizardPrefill, 'templateName' | 'templateLanguage' | 'variables' | 'sendExtras'> & { holdout: AbHoldoutChoice | null } {
  const { templateName, templateLanguage, variables, sendExtras } = prefillFromBroadcast({
    ...row, channel: 'whatsapp', template_name: version.template_name, template_language: version.template_language, template_variables: version.template_variables,
  });
  const usable = holdout && within(holdout.percent, 10, 50) && within(holdout.wait_hours, 1, 72) && HOLDOUT_METRICS.includes(holdout.metric);
  return {
    templateName, templateLanguage, variables, sendExtras,
    holdout: usable ? { percent: holdout.percent, metric: holdout.metric as AbHoldoutChoice['metric'], waitHours: holdout.wait_hours } : null,
  };
}

interface StoredVersion { template_name: string; template_language: string; template_variables: Record<string, unknown> | null }

/**
 * The version a duplicated A/B campaign starts with beside its own message (`row`): B, or A when the row already holds B's message (the
 * held-back people were released to B, which rewrites the row). Compared by content, not by the winner: the row and the versions are
 * read one after the other, so the winner can be newer than the row. Both values come from jsonb, which has one key order.
 */
export function otherVersion<T extends StoredVersion & { label: string }>(row: SourceRow, versions: T[]): T | undefined {
  const b = versions.find((v) => v.label === 'B');
  const same = b && b.template_name === row.template_name && b.template_language === row.template_language
    && JSON.stringify(b.template_variables ?? {}) === JSON.stringify(row.template_variables ?? {});
  return same ? versions.find((v) => v.label === 'A') : b;
}

/**
 * The name a new campaign starts with, so the wizard never has to ask for it: the template's
 * name (or the channel, for an Instagram text) and today's date, e.g. "diwali_offer · 19 Nov 2026".
 * The member can change it on the last step.
 */
export function defaultCampaignName(base: string, date: Date, locale?: string, timeZone?: string): string {
  const day = date.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone });
  return `${base.trim()} · ${day}`.slice(0, 200);
}
