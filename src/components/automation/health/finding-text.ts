/**
 * The words and links of one automation health finding (v1.5-k). Pure: the panel passes the translators in. Every text
 * comes from the finding's codes and counts, so the page reads the same with AI off.
 */
import { channelPath, channelSettingsPath } from '@/lib/channels/routes';
import { sequencePath } from '@/components/sequences/sequence-format';
import type { HealthFinding, RelatedItem } from '@/lib/automations/doctor/types';

/** A next-intl translator of one namespace. */
export interface Translator {
  (key: string, values?: Record<string, string | number>): string;
  has(key: string): boolean;
}
export interface FindingTranslators {
  /** AutomationHealth */
  t: Translator;
  /** Flows.builder.nodes */
  nodes: Translator;
  /** Automations.builder.steps */
  steps: Translator;
  /** FailureReasons.reasons */
  failures: Translator;
  /** Agents.activity.reasons */
  ai: Translator;
}

export interface FindingText {
  title: string;
  body: string;
  /** The item's own name, or what kind of item it is. Null for the workspace's AI. */
  item: string | null;
  step: string | null;
  reason: string | null;
  related: string | null;
  fix: string;
}

const CODE = /^[a-z0-9_]{1,64}$/i;
const known = (translate: Translator, key: string): string | null => (translate.has(key) ? translate(key) : null);

function stepText(finding: HealthFinding, tr: FindingTranslators): string | null {
  const type = finding.step?.type;
  if (!type || !CODE.test(type)) return null;
  return finding.item.kind === 'flow' ? known(tr.nodes, `${type}.label`) : known(tr.steps, type);
}

function reasonText(finding: HealthFinding, tr: FindingTranslators): string | null {
  const { reason, rule } = finding;
  // These reasons pick the body below; "other" says nothing.
  if (!reason || reason === 'other' || !CODE.test(reason) || rule === 'keyword_clash' || reason === 'other_language' || reason === 'not_approved') return null;
  if (rule === 'ai_not_replying') return known(tr.ai, reason);
  return known(tr.t, `reasons.${reason}`) ?? known(tr.failures, `${reason}.title`) ?? tr.t('reasonCode', { code: reason });
}

export function findingText(finding: HealthFinding, tr: FindingTranslators): FindingText {
  const { t } = tr;
  const nameOf = (item: { kind: string; name: string | null }) => item.name || t(`kinds.${item.kind}`);
  const values = { ...finding.facts, template: finding.label ?? '' };
  const body = finding.rule === 'keyword_clash'
    ? t(`clash.${finding.reason === 'flow_first' || finding.reason === 'flow_blocks_rule' ? finding.reason : 'both_run'}`, values)
    // A template that exists but only a sequence cannot use: its reason picks the words.
    : finding.reason === 'other_language' || finding.reason === 'not_approved' ? t(`sequenceTemplate.${finding.reason}`, values)
      : t(`rules.${finding.rule}.body`, values);
  return {
    title: t(`rules.${finding.rule}.title`),
    body,
    item: finding.item.kind === 'ai' ? null : nameOf(finding.item),
    step: stepText(finding, tr),
    reason: reasonText(finding, tr),
    related: finding.related?.length ? t('related', { names: finding.related.map(nameOf).join(', ') }) : null,
    fix: t(`fix.${finding.fix}`),
  };
}

function itemHref(item: Pick<RelatedItem, 'kind'> & { id: string | null }, channel: HealthFinding['item']['channel']): string {
  if (!item.id) return '/automation';
  if (item.kind === 'sequence') return sequencePath(channel ?? 'whatsapp', item.id);
  return channelPath(channel ?? 'whatsapp', item.kind === 'automation' ? 'automations' : 'flows', item.id);
}

/** Where the finding's Fix link goes. */
export function findingHref(finding: HealthFinding): string {
  const { item, fix } = finding;
  switch (fix) {
    case 'open_runs': {
      if (!item.id) return '/automation';
      const failed = finding.rule === 'flow_step_failing' || finding.rule === 'rule_step_failing' ? '?status=failed' : '';
      return (item.kind === 'flow' ? `/flows/${encodeURIComponent(item.id)}/runs` : channelPath(item.channel ?? 'whatsapp', 'automationLogs', item.id)) + failed;
    }
    case 'open_templates': return '/templates';
    case 'reconnect_number': return channelSettingsPath('whatsapp');
    case 'reconnect_instagram': return channelSettingsPath('instagram');
    case 'open_ai_settings':
    case 'add_knowledge': return '/agents';
    case 'open_billing': return '/settings?tab=plan';
    default: return itemHref(item, item.channel);
  }
}
