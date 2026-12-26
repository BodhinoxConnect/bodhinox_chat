// v2.3-d: the backup SMS of a "Send template" step, kept in the step as config.fallback_rule = { steps, on_marketing_limit } (lib/fallback/rule), so
// the published version freezes it. A typed value may hold {{...}} as in a Send SMS step; other kinds of value but the stop link have no meaning here.
//
// Judged wherever a flow goes live, like the template of a Send SMS step. Server only (validate.ts also runs in the browser).
import type { TenantTransaction } from '@/lib/db/tenant';
import { emailStepOf, sendFallbackEmailEnabled, sendFallbackEnabled } from '@/lib/fallback/flag';
import { checkFallbackRule, countsAsMarketing, FallbackRuleError, fallbackValueEntries, readFallbackRule } from '@/lib/fallback/rule';
import { FallbackSaveError, parseSavedRule } from '@/lib/fallback/save';
import { getT } from '@/lib/i18n/translate';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { canonicalJson } from './api-request';
import type { ValidationIssue } from './validate';

const t = getT('Validation.flows');

interface StepNode { node_key: string; node_type: string; config?: Record<string, unknown> | null }
const ruleOf = (node: StepNode): unknown => (node.node_type === 'send_template' ? node.config?.fallback_rule ?? null : null);

/** What stops the flow from going live, by step and field. `admin`: only an admin may answer for an approved text that says how to stop. With the
 * switch off a template that is no longer fit only warns, because the builder does not show the rule then, and every send checks its template again; how
 * the person can stop is not checked again, so that stays an error. */
export async function flowFallbackIssues(tx: TenantTransaction, accountId: string, nodes: ReadonlyArray<StepNode>, admin: boolean): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const node of nodes) {
    const raw = ruleOf(node);
    if (raw === null) continue;
    const at = (severity: 'error' | 'warning', key: string, field: string | null = null, values?: Record<string, string>) =>
      issues.push({ severity, scope: 'node', node_key: node.node_key, field: field ? `fallback_rule.${field}` : 'fallback_rule', message: t(key, values) });
    try {
      const rule = parseSavedRule(raw, 'flow');
      const field = fallbackValueEntries(rule).find(([, v]) => v.type === 'field');
      if (field) throw new FallbackSaveError('invalid_rule', field[0]);
      const rows = await tx.$queryRaw<{ language: string; category: string | null }[]>`SELECT language, category FROM message_templates
        WHERE account_id=${accountId}::uuid AND name=${String(node.config?.template_name ?? '')}`;
      const template = pickTemplateRow(rows, typeof node.config?.language === 'string' ? node.config.language : null);
      const { noStopLink } = await checkFallbackRule(tx, accountId, { ...rule, marketing: countsAsMarketing(template?.category) });
      if (noStopLink) at(admin ? 'warning' : 'error', admin ? 'smsNoStopLink' : 'smsNoStopLinkAdmin', 'values');
      if (!sendFallbackEnabled()) at('warning', 'backupSmsOff');
      else if (emailStepOf(rule) && !sendFallbackEmailEnabled()) at('warning', 'backupEmailOff', 'email');
    } catch (error) {
      if (!(error instanceof FallbackSaveError || error instanceof FallbackRuleError)) throw error;
      at(sendFallbackEnabled() ? 'error' : 'warning', error.code === 'invalid_rule' ? (error.field?.startsWith('email') ? 'backupEmailInvalid' : 'backupSmsInvalid') : error.code, error.field, { name: error.field?.replace(/^values\./, '') ?? '' });
    }
  }
  return issues;
}

/** Whether a save would add or change a rule while the switch is off: refused, as for a step that is not turned on. One the draft has stays. */
export function addsFallbackWhileOff(nodes: ReadonlyArray<StepNode>, before: ReadonlyArray<StepNode>): boolean {
  if (sendFallbackEmailEnabled()) return false;
  // With only the email switched off, only the email part counts. A part that cannot be read is no email that could go out.
  const part = (node: StepNode) => (sendFallbackEnabled() ? emailStepOf(readFallbackRule(ruleOf(node))) ?? null : ruleOf(node));
  const kept = new Map(before.map((node) => [node.node_key, canonicalJson(part(node))]));
  return nodes.some((node) => part(node) !== null && kept.get(node.node_key) !== canonicalJson(part(node)));
}
