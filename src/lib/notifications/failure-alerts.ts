/**
 * Alerts owners and admins when a flow run or an automation (rule) fails (V1 batch A), on the worker
 * connection. At most one alert per flow/automation per clock hour: the atomic hourly counter upsert in
 * automation_failure_alerts decides whether this is the first failure of the hour (new 'flow_failed'
 * notification through createNotification, so preferences, email and push apply) or a repeat (the same
 * notification's body shows the count; no new row, email or push). Counter and notification commit in
 * one transaction. The unique (account_id, user_id, dedupe_key) index is a second guard. The first failure
 * of an hour deletes that source's rows from earlier hours (only the current hour is ever read).
 *
 * Bodies are fixed English plus the member-chosen flow/automation name and a regex-checked reason code;
 * never customer content or a step's error text (which can contain a phone number). Logs carry ids only.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { getT } from '@/lib/i18n/translate';
import { workspaceAdmins } from './emit';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A run's end reason when it is an engine code, else 'step_failed' (no free text reaches a body). */
export function safeReasonCode(reason: string): string {
  return /^[a-z0-9_]{1,60}$/.test(reason) ? reason : 'step_failed';
}

export interface FailureAlertInput {
  accountId: string;
  kind: 'flow' | 'automation';
  sourceId: string;
  title: string;
  link: string;
  firstBody: string;
  repeatBody: (failures: number) => string;
}

/** Count this failure in its hour and alert on the first one; returns the hour's failure count. */
export async function recordFailureAlert(tx: TenantTransaction, input: FailureAlertInput): Promise<number> {
  const [row] = await tx.$queryRaw<{ failures: number; bucket: string }[]>`
    INSERT INTO automation_failure_alerts(account_id, source_kind, source_id, hour_start)
    VALUES(${input.accountId}::uuid, ${input.kind}, ${input.sourceId}::uuid, date_trunc('hour', now()))
    ON CONFLICT (account_id, source_kind, source_id, hour_start)
      DO UPDATE SET failures = automation_failure_alerts.failures + 1, last_failed_at = now()
    RETURNING failures, to_char(hour_start AT TIME ZONE 'UTC', 'YYYYMMDDHH24') AS bucket`;
  const failures = Number(row.failures);
  const dedupeKey = `flow-failed:${input.kind}:${input.sourceId}:${row.bucket}`;
  if (failures === 1) {
    // Only the current hour's row is ever read: drop this source's older ones.
    await tx.$executeRaw`
      DELETE FROM automation_failure_alerts WHERE account_id=${input.accountId}::uuid AND source_kind=${input.kind}
        AND source_id=${input.sourceId}::uuid AND hour_start < date_trunc('hour', now())`;
    await createNotification(tx, {
      accountId: input.accountId,
      userIds: await workspaceAdmins(tx, input.accountId),
      event: 'flow_failed',
      title: input.title,
      body: input.firstBody,
      link: input.link,
      dedupeKey,
    });
  } else {
    await tx.$executeRaw`
      UPDATE notifications SET body=${input.repeatBody(failures)}
      WHERE account_id=${input.accountId}::uuid AND type='flow_failed' AND dedupe_key=${dedupeKey}`;
  }
  return failures;
}

const nameOf = (raw: string | null | undefined, fallback: string) => (raw ?? '').trim().slice(0, 120) || fallback;

/**
 * Backlog 267: a step of a flow or rule had nothing to send, because its message was empty once the variables were filled in. Names the
 * flow or rule and the kind of step, once per flow or rule and day (UTC), in the workspace app's language. Never throws.
 */
export async function notifyBlankMessage(input: { accountId: string; kind: 'flow' | 'automation'; sourceId: string; stepType: string }): Promise<void> {
  const { accountId, kind, sourceId } = input;
  try {
    if (!UUID.test(accountId) || !UUID.test(sourceId)) return;
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const rows = kind === 'flow'
        ? await tx.$queryRaw<{ name: string | null }[]>`SELECT name FROM flows WHERE account_id=${accountId}::uuid AND id=${sourceId}::uuid`
        : await tx.$queryRaw<{ name: string | null }[]>`SELECT name FROM automations WHERE account_id=${accountId}::uuid AND id=${sourceId}::uuid`;
      if (!rows.length) return;
      const t = getT('Settings.instagram.notifications');
      const step = kind === 'flow' ? getT('Flows.builder.nodes')(`${input.stepType}.label`) : getT('Automations.builder.steps')(input.stepType);
      await createNotification(tx, {
        accountId, userIds: await workspaceAdmins(tx, accountId), event: 'flow_failed',
        title: t('blankMessageTitle', { name: nameOf(rows[0].name, kind === 'flow' ? 'Flow' : 'Automation') }).slice(0, 200),
        body: t('blankMessageBody', { step }),
        link: kind === 'flow' ? `/flows/${sourceId}/runs` : `/automations/${sourceId}/logs`,
        dedupeKey: `blank-message:${kind}:${sourceId}:${new Date().toISOString().slice(0, 10)}`,
      });
    }, getWorkerPrisma());
  } catch {
    console.error('[notifications] blank message alert failed', { kind, sourceId });
  }
}

/** A flow run failed. Never throws. */
export async function notifyFlowFailed(input: { accountId: string; flowId: string; reason: string; handedOff: boolean }): Promise<void> {
  const { accountId, flowId } = input;
  // Told already, with the step (notifyBlankMessage).
  if (input.reason === 'blank_message') return;
  try {
    if (!UUID.test(accountId) || !UUID.test(flowId)) return;
    const code = safeReasonCode(input.reason);
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const rows = await tx.$queryRaw<{ name: string | null }[]>`
        SELECT name FROM flows WHERE account_id=${accountId}::uuid AND id=${flowId}::uuid`;
      if (!rows.length) return;
      const name = nameOf(rows[0].name, 'A flow');
      await recordFailureAlert(tx, {
        accountId, kind: 'flow', sourceId: flowId,
        title: `Flow "${name}" failed`,
        link: `/flows/${flowId}/runs`,
        firstBody: input.handedOff
          ? `A step failed (${code}). The chat was handed to your team and the bot is paused there.`
          : `A step failed (${code}). No customer was waiting on a reply, so no chat was handed over.`,
        repeatBody: (n) => `${n} runs of this flow failed in the last hour (latest: ${code}). Chats with a waiting customer were handed to your team.`,
      });
    }, getWorkerPrisma());
  } catch {
    console.error('[notifications] flow failed alert failed', { flowId });
  }
}

/** An automation (rule) run failed. The step's error text is never included. Never throws. */
export async function notifyAutomationFailed(input: { accountId: string; automationId: string; name: string | null | undefined }): Promise<void> {
  const { accountId, automationId } = input;
  try {
    if (!UUID.test(accountId) || !UUID.test(automationId)) return;
    const name = nameOf(input.name, 'An automation');
    await withTenant({ accountId, role: 'owner' }, (tx) => recordFailureAlert(tx, {
      accountId, kind: 'automation', sourceId: automationId,
      title: `Automation "${name}" failed`,
      link: `/automations/${automationId}/logs`,
      firstBody: 'A step failed. Open the automation log to see which one.',
      repeatBody: (n) => `${n} runs of this automation failed in the last hour. Open the automation log to see why.`,
    }), getWorkerPrisma());
  } catch {
    console.error('[notifications] automation failed alert failed', { automationId });
  }
}
