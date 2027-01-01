/**
 * The fixed, read-only checks behind the automation health page (v1.5-k). Each reads counts, codes, ids and names inside
 * the caller's worker transaction, filters every table on account_id and has a LIMIT; rules.ts decides what is a finding.
 *
 * Never selected: message text, run variables, automation_logs.error_message, a log entry's detail, phone numbers.
 */
import { Prisma } from '@prisma/client';
import type { Channel } from '@/types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { consentStatusV2Enabled } from '@/lib/contacts/consent-status-flag';
import { commentPublishContext } from '@/lib/instagram/comment-publish';
import { igAdCommentsEnabled } from '@/lib/instagram/config';
import { instagramOrderFlowsEnabled } from '@/lib/flows/instagram-orders-flag';
import { productCardsEnabled } from '@/lib/flows/product-cards-flag';
import { readWorkspaceCapabilities } from '@/lib/flows/capabilities';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { flowSendFailurePathEnabled } from '@/lib/flows/send-failure-flag';
import { oneTimeCodesEnabled } from '@/lib/flows/one-time-code-config';
import { flowTicketStepEnabled } from '@/lib/customer-tickets/flag';
import { flowDateDaysBeforeEnabled } from '@/lib/flows/date-days-before';
import { validateFlowForActivation } from '@/lib/flows/validate';
import { flowFallbackIssues } from '@/lib/flows/fallback-step';
import { paidServicesFor, smsTemplatesFor, type VersionNode } from '@/lib/flows/versions';
import type { FlowChannelScope, FlowTriggerType } from '@/lib/flows/types';
import { accountIssue } from '@/lib/whatsapp/account-issue';
import { loadFlowFormLookup } from '@/lib/whatsapp/forms/flow-lookup';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { SUMMARY_SETTLE_MS } from '../failure-summary';
import { buildStepsTree, type BuilderStepNode, type DbStep } from '../steps-tree';
import { validateStepsForActivation, validateTriggerForActivation } from '../validate';
import {
  aiSkips, channelOfScope, DROP_OFF_MIN, dropOff, flowFailures, instagramProblems, keywordClashes, LATE_GRACE_HOURS, numberProblems,
  publishChecks, ruleFailures, sequenceFailures, STUCK_GRACE_HOURS, stuckFlowRuns, stuckRuleRuns, templateProblems,
  type ItemRef, type KeywordItem, type PublishCheckRow, type TemplateUseRow,
} from './rules';
import { WINDOW_DAYS, type HealthFinding } from './types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Live flows, and live rules, put through the publish checks. */
const CHECKED_ITEMS = 200;
const KEYWORD_ITEMS = 1000;
const GROUPS = 500;
const WAITING_RUNS = 2000;
const DROP_OFF_STEPS = 20;
const TEMPLATE_USES = 2000;

export interface ScanWindow { from: Date; to: Date }
export const scanWindow = (now: Date): ScanWindow => ({ from: new Date(now.getTime() - WINDOW_DAYS * DAY_MS), to: now });

export interface SignalResult { findings: HealthFinding[]; truncated?: boolean }
export interface HealthSignal { name: string; read: (tx: TenantTransaction, accountId: string, window: ScanWindow) => Promise<SignalResult> }

const channelOf = (value: string | null): Channel => (value === 'instagram' ? 'instagram' : 'whatsapp');
const flowRef = (row: { id: string; name: string | null; scope: string | null }): ItemRef => ({ id: row.id, name: row.name, channel: channelOfScope(row.scope) });
const ruleRef = (row: { id: string; name: string | null; channel: string | null }): ItemRef => ({ id: row.id, name: row.name, channel: channelOf(row.channel) });

/** Runs of the live version of a live flow. Draft test runs have no version, and runs of an older version say nothing about the one that is live now. */
const onLiveVersion = (accountId: string) => Prisma.sql`flow_version_id IN (SELECT published_version_id FROM flows WHERE account_id=${accountId}::uuid AND status='active')`;

/** The step's type in the flow's live version; null once the step is gone. */
const nodeType = (key: Prisma.Sql) => Prisma.sql`(SELECT e.node->>'node_type' FROM flow_versions v, jsonb_array_elements(v.nodes) AS e(node)
  WHERE v.account_id=f.account_id AND v.id=f.published_version_id AND e.node->>'node_key'=${key} LIMIT 1)`;

async function flowFailureSignal(tx: TenantTransaction, accountId: string, { from, to }: ScanWindow): Promise<SignalResult> {
  const rows = await tx.$queryRaw<{ id: string; name: string | null; scope: string; node_key: string | null; node_type: string | null; reason: string | null; n: number; last_at: Date }[]>(Prisma.sql`
    WITH g AS (SELECT flow_id, current_node_key, end_reason, count(*)::int AS n, max(ended_at) AS last_at FROM flow_runs
      WHERE account_id=${accountId}::uuid AND status='failed' AND ended_at >= ${from}::timestamptz AND ended_at < ${to}::timestamptz
        AND ${onLiveVersion(accountId)}
      GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2, 3 LIMIT ${GROUPS})
    SELECT f.id::text AS id, f.name, f.channel_scope AS scope, g.current_node_key AS node_key, g.end_reason AS reason, g.n, g.last_at,
      ${nodeType(Prisma.sql`g.current_node_key`)} AS node_type
    FROM g JOIN flows f ON f.account_id=${accountId}::uuid AND f.id=g.flow_id`);
  if (!rows.length) return { findings: [] };
  const started = await tx.$queryRaw<{ id: string; n: number }[]>(Prisma.sql`SELECT flow_id::text AS id, count(*)::int AS n FROM flow_runs
    WHERE account_id=${accountId}::uuid AND started_at >= ${from}::timestamptz AND started_at < ${to}::timestamptz
      AND flow_id = ANY(${[...new Set(rows.map((row) => row.id))]}::uuid[]) AND ${onLiveVersion(accountId)} GROUP BY 1`);
  const startedBy = new Map(started.map((row) => [row.id, row.n]));
  return {
    findings: flowFailures(rows.map((row) => ({ flow: flowRef(row), nodeKey: row.node_key, nodeType: row.node_type, reason: row.reason, count: row.n, started: startedBy.get(row.id) ?? 0, lastAt: row.last_at }))),
    truncated: rows.length >= GROUPS,
  };
}

async function ruleFailureSignal(tx: TenantTransaction, accountId: string, window: ScanWindow): Promise<SignalResult> {
  // A rule run is stored as 'failed' until it ends, so both ends are read a little earlier (as the failure summary does).
  const from = new Date(window.from.getTime() - SUMMARY_SETTLE_MS);
  const to = new Date(window.to.getTime() - SUMMARY_SETTLE_MS);
  const rules = await tx.$queryRaw<{ id: string; name: string | null; channel: string; step_type: string | null; n: number; started: number; last_at: Date }[]>(Prisma.sql`
    WITH l AS (SELECT automation_id, status, steps_executed, created_at FROM automation_logs
        WHERE account_id=${accountId}::uuid AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
          AND automation_id IN (SELECT id FROM automations WHERE account_id=${accountId}::uuid AND is_active)),
      g AS (SELECT l.automation_id, s.step_type, count(*)::int AS n, max(l.created_at) AS last_at FROM l
        LEFT JOIN LATERAL (SELECT e->>'step_type' AS step_type
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(l.steps_executed)='array' THEN l.steps_executed ELSE '[]'::jsonb END) WITH ORDINALITY x(e, o)
          WHERE e->>'status'='failed' ORDER BY o DESC LIMIT 1) s ON true
        WHERE l.status='failed' GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT ${GROUPS})
    SELECT a.id::text AS id, a.name, a.channel, g.step_type, g.n, g.last_at, (SELECT count(*)::int FROM l WHERE l.automation_id=a.id) AS started
    FROM g JOIN automations a ON a.account_id=${accountId}::uuid AND a.id=g.automation_id`);
  // Merging two contacts also moves updated_at, so only steps first tried from a day before the window count (failure-summary.ts).
  const sequences = await tx.$queryRaw<{ id: string; name: string | null; channel: string; reason: string | null; n: number; last_at: Date }[]>(Prisma.sql`
    SELECT q.id::text AS id, q.name, q.channel, s.reason, count(*)::int AS n, max(s.updated_at) AS last_at
    FROM sequence_message_sends s JOIN sequences q ON q.account_id=s.account_id AND q.id=s.sequence_id
      JOIN sequence_messages m ON m.account_id=s.account_id AND m.id=s.sequence_message_id AND m.active
    WHERE s.account_id=${accountId}::uuid AND s.status='failed' AND q.status='active'
      AND s.updated_at >= ${from}::timestamptz AND s.updated_at < ${to}::timestamptz
      AND s.created_at >= ${new Date(from.getTime() - DAY_MS)}::timestamptz
    GROUP BY q.id, q.name, q.channel, s.reason ORDER BY n DESC, q.id, s.reason LIMIT ${GROUPS}`);
  return {
    findings: [
      ...ruleFailures(rules.map((row) => ({ rule: ruleRef(row), stepType: row.step_type, count: row.n, started: row.started, lastAt: row.last_at }))),
      ...sequenceFailures(sequences.map((row) => ({ sequence: ruleRef(row), reason: row.reason, count: row.n, lastAt: row.last_at }))),
    ],
    truncated: rules.length >= GROUPS || sequences.length >= GROUPS,
  };
}

async function stuckSignal(tx: TenantTransaction, accountId: string, { to: now }: ScanWindow): Promise<SignalResult> {
  const late = new Date(now.getTime() - LATE_GRACE_HOURS * HOUR_MS);
  // Candidates only: isStuck() applies each run's own time-out. A paused flow's runs still have to finish; a switched-off rule's waits are dropped.
  const runs = await tx.$queryRaw<{ id: string; name: string | null; scope: string; policy: unknown; last_advanced_at: Date; delay_until: Date | null; wait_until: Date | null }[]>(Prisma.sql`
    SELECT f.id::text AS id, f.name, f.channel_scope AS scope, COALESCE(v.fallback_policy, f.fallback_policy) AS policy,
      r.last_advanced_at, r.delay_until, r.wait_until
    FROM flow_runs r JOIN flows f ON f.account_id=r.account_id AND f.id=r.flow_id
      LEFT JOIN flow_versions v ON v.account_id=r.account_id AND v.id=r.flow_version_id
    WHERE r.account_id=${accountId}::uuid AND r.status='active' AND f.status IN ('active','paused') AND r.flow_version_id IS NOT NULL
      AND CASE WHEN r.delay_until IS NOT NULL THEN r.delay_until < ${late}::timestamptz
        ELSE GREATEST(r.last_advanced_at, r.wait_until) < ${new Date(now.getTime() - STUCK_GRACE_HOURS * HOUR_MS)}::timestamptz END
    ORDER BY r.last_advanced_at, r.id LIMIT ${WAITING_RUNS}`);
  const rules = await tx.$queryRaw<{ id: string; name: string | null; channel: string; n: number }[]>(Prisma.sql`
    SELECT a.id::text AS id, a.name, a.channel, count(*)::int AS n
    FROM automation_pending_executions p JOIN automations a ON a.account_id=p.account_id AND a.id=p.automation_id
    WHERE p.account_id=${accountId}::uuid AND p.status='pending' AND a.is_active
      AND p.run_at >= ${new Date(now.getTime() - 30 * DAY_MS)}::timestamptz AND p.run_at < ${late}::timestamptz
    GROUP BY a.id, a.name, a.channel ORDER BY n DESC, a.id LIMIT ${GROUPS}`);
  return {
    findings: [
      ...stuckFlowRuns(runs.map((row) => ({ flow: flowRef(row), policy: row.policy, lastAdvancedAt: row.last_advanced_at, delayUntil: row.delay_until, waitUntil: row.wait_until })), now),
      ...stuckRuleRuns(rules.map((row) => ({ rule: ruleRef(row), count: row.n }))),
    ],
    truncated: runs.length >= WAITING_RUNS || rules.length >= GROUPS,
  };
}

async function dropOffSignal(tx: TenantTransaction, accountId: string, { from, to }: ScanWindow): Promise<SignalResult> {
  const started = Prisma.sql`account_id=${accountId}::uuid AND started_at >= ${from}::timestamptz AND started_at < ${to}::timestamptz`;
  const rows = await tx.$queryRaw<{ id: string; name: string | null; scope: string; node_key: string; node_type: string | null; timed_out: number; entered: number }[]>(Prisma.sql`
    WITH g AS (SELECT flow_id, current_node_key AS node_key, count(*)::int AS n FROM flow_runs
      WHERE ${started} AND status='timed_out' AND current_node_key IS NOT NULL AND ${onLiveVersion(accountId)}
      GROUP BY 1, 2 HAVING count(*) >= ${DROP_OFF_MIN} ORDER BY 3 DESC, 1, 2 LIMIT ${DROP_OFF_STEPS})
    SELECT f.id::text AS id, f.name, f.channel_scope AS scope, g.node_key, g.n AS timed_out, ${nodeType(Prisma.sql`g.node_key`)} AS node_type,
      (SELECT count(DISTINCT e.flow_run_id)::int FROM (SELECT id FROM flow_runs WHERE ${started} AND flow_id=g.flow_id AND ${onLiveVersion(accountId)}) r
        JOIN flow_run_events e ON e.account_id=${accountId}::uuid AND e.flow_run_id=r.id AND e.event_type='node_entered' AND e.node_key=g.node_key) AS entered
    FROM g JOIN flows f ON f.account_id=${accountId}::uuid AND f.id=g.flow_id`);
  return { findings: dropOff(rows.map((row) => ({ flow: flowRef(row), nodeKey: row.node_key, nodeType: row.node_type, timedOut: row.timed_out, entered: row.entered }))) };
}

/** The step type a rule issue's path points at ("steps[1].yes.steps[0].url"), or null for the trigger and the list itself. */
export function stepTypeAt(path: string, steps: readonly BuilderStepNode[]): string | null {
  let list = steps;
  let found: BuilderStepNode | undefined;
  for (const match of path.matchAll(/steps\[(\d+)\]|\b(yes|no)\b/g)) {
    if (match[1] !== undefined) {
      found = list[Number(match[1])];
      if (!found) return null;
    } else if (found) list = found.branches[match[2] as 'yes' | 'no'];
  }
  return found?.step_type ?? null;
}

async function publishCheckSignal(tx: TenantTransaction, accountId: string): Promise<SignalResult> {
  const flows = await tx.$queryRaw<{ id: string; name: string | null; scope: FlowChannelScope; trigger_type: FlowTriggerType; trigger_config: Record<string, unknown> | null;
    extra_triggers: unknown; entry_node_id: string | null; fallback_policy: unknown; nodes: VersionNode[] }[]>(Prisma.sql`
    SELECT f.id::text AS id, f.name, v.channel_scope AS scope, v.trigger_type, v.trigger_config, v.extra_triggers, v.entry_node_id, v.fallback_policy, v.nodes
    FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
    WHERE f.account_id=${accountId}::uuid AND f.status='active' ORDER BY f.updated_at DESC, f.id LIMIT ${CHECKED_ITEMS + 1}`);
  const checked: PublishCheckRow[] = [];
  if (flows.length) {
    // The same inputs publishing uses, read once. Loops between flows were checked when each was set live.
    const everyNode = flows.flatMap((flow) => flow.nodes ?? []);
    const caps = await readWorkspaceCapabilities(tx, accountId);
    const forms = everyNode.some((node) => node.node_type === 'send_form') ? await loadFlowFormLookup(tx, accountId) : undefined;
    const paidServices = await paidServicesFor(tx, accountId, everyNode);
    const context = { forms, caps, paidServices, consentV2: consentStatusV2Enabled(), oneTimeCodes: oneTimeCodesEnabled(), ticketStep: flowTicketStepEnabled(), dateDaysBefore: flowDateDaysBeforeEnabled(), sendFailurePath: flowSendFailurePathEnabled(), adComments: igAdCommentsEnabled(), instagramOrders: instagramOrderFlowsEnabled(), productCards: productCardsEnabled(), comments: await commentPublishContext(tx, accountId), smsTemplates: await smsTemplatesFor(tx, accountId, everyNode) };
    for (const flow of flows.slice(0, CHECKED_ITEMS)) {
      const nodes = (flow.nodes ?? []).map((node) => ({ node_key: node.node_key, node_type: node.node_type, config: node.config ?? {} }));
      const errors = [...validateFlowForActivation({
        id: flow.id, name: flow.name ?? '', trigger_type: flow.trigger_type, trigger_config: flow.trigger_config ?? {},
        extra_triggers: flow.extra_triggers ?? [], entry_node_id: flow.entry_node_id, fallback_policy: flow.fallback_policy ?? {}, channel_scope: flow.scope,
      }, nodes, context), ...await flowFallbackIssues(tx, accountId, nodes, true)].filter((issue) => issue.severity === 'error');
      if (!errors.length) continue;
      const nodeKey = errors[0].node_key ?? null;
      checked.push({ kind: 'flow', ref: flowRef(flow), problems: errors.length, nodeKey, stepType: nodes.find((node) => node.node_key === nodeKey)?.node_type ?? null });
    }
  }
  const rules = await tx.$queryRaw<{ id: string; name: string | null; channel: string; trigger_type: string; trigger_config: unknown }[]>(Prisma.sql`
    SELECT id::text AS id, name, channel, trigger_type, trigger_config FROM automations
    WHERE account_id=${accountId}::uuid AND is_active ORDER BY updated_at DESC, id LIMIT ${CHECKED_ITEMS + 1}`);
  const checkedRules = rules.slice(0, CHECKED_ITEMS);
  // One query for every rule's steps, not one per rule.
  const steps = checkedRules.length ? await tx.$queryRaw<(DbStep & { automation_id: string })[]>(Prisma.sql`
    SELECT automation_id::text AS automation_id, id::text AS id, parent_step_id::text AS parent_step_id, branch, step_type, step_config, position
    FROM automation_steps WHERE account_id=${accountId}::uuid AND automation_id = ANY(${checkedRules.map((rule) => rule.id)}::uuid[])
    ORDER BY position, id LIMIT 20000`) : [];
  const stepsOf = new Map<string, DbStep[]>();
  for (const row of steps) stepsOf.set(row.automation_id, [...(stepsOf.get(row.automation_id) ?? []), row]);
  for (const rule of checkedRules) {
    const tree = buildStepsTree(stepsOf.get(rule.id) ?? []);
    const channel = channelOf(rule.channel);
    const issues = [...validateTriggerForActivation(rule.trigger_type, rule.trigger_config, tree, channel), ...validateStepsForActivation(tree, channel)];
    if (issues.length) checked.push({ kind: 'automation', ref: ruleRef(rule), problems: issues.length, nodeKey: null, stepType: stepTypeAt(issues[0].path, tree) });
  }
  return { findings: publishChecks(checked), truncated: flows.length > CHECKED_ITEMS || rules.length > CHECKED_ITEMS };
}

async function keywordSignal(tx: TenantTransaction, accountId: string): Promise<SignalResult> {
  const flows = await tx.$queryRaw<{ id: string; name: string | null; created_at: Date; number_id: string | null; scope: string; trigger_type: string; trigger_config: unknown; extra_triggers: unknown }[]>(Prisma.sql`
    SELECT f.id::text AS id, f.name, f.created_at, f.whatsapp_config_id::text AS number_id, v.channel_scope AS scope, v.trigger_type, v.trigger_config, v.extra_triggers
    FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
    WHERE f.account_id=${accountId}::uuid AND f.status='active' ORDER BY f.created_at, f.id LIMIT ${KEYWORD_ITEMS}`);
  const rules = await tx.$queryRaw<{ id: string; name: string | null; created_at: Date; channel: string; trigger_config: unknown }[]>(Prisma.sql`
    SELECT id::text AS id, name, created_at, channel, trigger_config FROM automations
    WHERE account_id=${accountId}::uuid AND is_active AND trigger_type='keyword_match' ORDER BY created_at, id LIMIT ${KEYWORD_ITEMS}`);
  const items: KeywordItem[] = [
    ...flows.map((flow) => ({
      kind: 'flow' as const, id: flow.id, name: flow.name, scope: flow.scope, numberId: flow.number_id, createdAt: flow.created_at,
      triggers: effectiveTriggers(flow).filter((trigger) => trigger.trigger_type === 'keyword').map((trigger) => trigger.config as KeywordItem['triggers'][number]),
    })),
    ...rules.map((rule) => ({
      kind: 'automation' as const, id: rule.id, name: rule.name, scope: rule.channel, numberId: null, createdAt: rule.created_at,
      triggers: [(rule.trigger_config ?? {}) as KeywordItem['triggers'][number]],
    })),
  ];
  return { findings: keywordClashes(items), truncated: flows.length >= KEYWORD_ITEMS || rules.length >= KEYWORD_ITEMS };
}

interface TemplateCopy { language: string | null; status: string | null }

/** The copy a sequence step sends, as loadStepTemplate (lib/sequences/templates.ts) picks it: the exact language, or an approved copy first. */
export function pickSequenceCopy<T extends TemplateCopy>(copies: readonly T[], language: string | null): T | undefined {
  const usable = language === null ? copies : copies.filter((copy) => copy.language?.toLowerCase() === language.toLowerCase());
  return usable.find((copy) => copy.status?.toUpperCase() === 'APPROVED') ?? usable[0];
}

async function templateSignal(tx: TenantTransaction, accountId: string): Promise<SignalResult> {
  const uses = await tx.$queryRaw<{ kind: 'flow' | 'automation' | 'sequence'; id: string; name: string | null; scope: string; node_key: string | null; step_type: string | null; template: string; language: string | null }[]>(Prisma.sql`
    SELECT * FROM (
      SELECT 'flow' AS kind, f.id::text AS id, f.name, v.channel_scope AS scope, e.node->>'node_key' AS node_key, e.node->>'node_type' AS step_type,
        e.node->'config'->>'template_name' AS template, e.node->'config'->>'language' AS language
      FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id, jsonb_array_elements(v.nodes) AS e(node)
      WHERE f.account_id=${accountId}::uuid AND f.status='active' AND e.node->>'node_type'='send_template'
      UNION ALL
      SELECT 'automation', a.id::text, a.name, a.channel, NULL, s.step_type, s.step_config->>'template_name', s.step_config->>'language'
      FROM automations a JOIN automation_steps s ON s.account_id=a.account_id AND s.automation_id=a.id
      WHERE a.account_id=${accountId}::uuid AND a.is_active AND s.step_type='send_template'
      UNION ALL
      SELECT 'sequence', q.id::text, q.name, q.channel, NULL, NULL, m.template_name, m.template_language
      FROM sequences q JOIN sequence_messages m ON m.account_id=q.account_id AND m.sequence_id=q.id
      WHERE q.account_id=${accountId}::uuid AND q.status='active' AND m.active
    ) u WHERE btrim(template) <> '' ORDER BY kind, id, node_key, template LIMIT ${TEMPLATE_USES}`);
  if (!uses.length) return { findings: [] };
  const rows = await tx.$queryRaw<{ name: string; language: string | null; status: string | null }[]>(Prisma.sql`
    SELECT name, language, status FROM message_templates
    WHERE account_id=${accountId}::uuid AND name = ANY(${[...new Set(uses.map((use) => use.template))]}::text[]) ORDER BY id LIMIT 10000`);
  const copies = new Map<string, typeof rows>();
  for (const row of rows) copies.set(row.name, [...(copies.get(row.name) ?? []), row]);
  return {
    findings: templateProblems(uses.map((use): TemplateUseRow => {
      const named = copies.get(use.template) ?? [];
      const copy = use.kind === 'sequence' ? pickSequenceCopy(named, use.language) : pickTemplateRow(named, use.language);
      return {
        kind: use.kind, ref: use.kind === 'flow' ? flowRef(use) : ruleRef({ ...use, channel: use.scope }), nodeKey: use.node_key, stepType: use.step_type,
        template: use.template, known: named.length > 0, status: copy ? copy.status ?? '' : null,
      };
    })),
    truncated: uses.length >= TEMPLATE_USES,
  };
}

async function numberSignal(tx: TenantTransaction, accountId: string, { to: now }: ScanWindow): Promise<SignalResult> {
  // A broken number matters here only while something is live on its channel.
  const [live] = await tx.$queryRaw<{ whatsapp: boolean; instagram: boolean }[]>(Prisma.sql`
    WITH c AS (
      SELECT v.channel_scope AS scope FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
        WHERE f.account_id=${accountId}::uuid AND f.status='active'
      UNION SELECT channel FROM automations WHERE account_id=${accountId}::uuid AND is_active
      UNION SELECT channel FROM sequences WHERE account_id=${accountId}::uuid AND status='active')
    SELECT COALESCE(bool_or(scope IN ('whatsapp','any')), false) AS whatsapp, COALESCE(bool_or(scope IN ('instagram','any')), false) AS instagram FROM c`);
  const findings: HealthFinding[] = [];
  if (live?.whatsapp) {
    // An admin-removed number is 'disconnected' with its token cleared (readChannelFacts): not a problem.
    const rows = await tx.$queryRaw<(Parameters<typeof accountIssue>[0] & { id: string; display_name: string | null; status: string; token_refused: boolean })[]>(Prisma.sql`
      SELECT id::text AS id, display_name, status, COALESCE(health_error='token', false) AS token_refused,
        meta_account_event, meta_account_detail, meta_account_event_at, meta_account_until, connected_at
      FROM whatsapp_config WHERE account_id=${accountId}::uuid AND NOT (status='disconnected' AND access_token='') ORDER BY id LIMIT ${GROUPS}`);
    findings.push(...numberProblems(rows.map((row) => ({
      id: row.id, displayName: row.display_name, status: row.status, tokenRefused: row.token_refused, issue: accountIssue(row, now)?.event ?? null,
    }))));
  }
  if (live?.instagram) {
    findings.push(...instagramProblems(await tx.$queryRaw<{ id: string; username: string | null; status: string }[]>(Prisma.sql`
      SELECT id::text AS id, username, status FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND status IN ('token_invalid','permission_missing') ORDER BY id LIMIT ${GROUPS}`)));
  }
  return { findings };
}

async function aiSkipSignal(tx: TenantTransaction, accountId: string, { from, to }: ScanWindow): Promise<SignalResult> {
  return { findings: aiSkips(await tx.$queryRaw<{ reason: string; count: number }[]>(Prisma.sql`
    SELECT reason, count(*)::int AS count FROM ai_reply_events
    WHERE account_id=${accountId}::uuid AND outcome IN ('skipped','handed_off','error')
      AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
    GROUP BY outcome, reason ORDER BY 2 DESC, 1 LIMIT ${GROUPS}`)) };
}

/** Every check, in the order it runs. The names are stored in failed_signals and worded on the page. */
export const HEALTH_SIGNALS: HealthSignal[] = [
  { name: 'flow_failures', read: flowFailureSignal },
  { name: 'rule_failures', read: ruleFailureSignal },
  { name: 'stuck', read: stuckSignal },
  { name: 'drop_off', read: dropOffSignal },
  { name: 'publish_checks', read: publishCheckSignal },
  { name: 'keyword_clash', read: keywordSignal },
  { name: 'templates', read: templateSignal },
  { name: 'numbers', read: numberSignal },
  { name: 'ai_skips', read: aiSkipSignal },
];
