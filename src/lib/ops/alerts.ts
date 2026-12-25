import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { evaluateOpsHealth, healthThresholds, readOpsHealth, readVoiceOps, voiceFailures,
  type DeepHealth, type HealthStatus, type OpsHealthRow, type VoiceOpsRow } from './health';

/**
 * Secondary alert hook (Phase 15). The worker calls tick() after each scheduling pass; at most every
 * 60 s it reads crm_ops_health() as the worker role and POSTs to OPS_ALERT_WEBHOOK_URL when the status
 * changes, repeating every 15 minutes while it stays `down`. A change to `ok` or `degraded` is sent only
 * once it holds for two consecutive checks (a backlog hovering at the threshold does not flap); `down`
 * is sent at once. Unset URL = no-op with no database read.
 *
 * State is shared (v1.1-a): the ops_alert_state row holds what was last reported, a held status and
 * when the last alert went out, so every worker replica agrees and a restart does not forget a
 * reported `down`. Each 60 s check is claimed by one replica (a fenced token on the row, database
 * clock only); the others skip that check. When the row cannot be reached, the replica checks with a
 * local copy of the last state it saw so an alert still goes out, and records what it sent on its next
 * shared check: after a database outage each replica may send one extra alert (docs/runbooks/alerts.md).
 * The payload carries check names and numbers only. It cannot report the worker's own death, which is
 * why an external uptime monitor on /api/health is the primary alert (docs/runbooks/alerts.md).
 */
export type AlertTickResult = 'disabled' | 'skipped' | 'unchanged' | 'held' | 'sent' | 'failed';
export interface OpsAlertPayload {
  source: 'bodhinox-worker';
  /** One-line summary, so chat webhooks that need a `text` field (Slack, Google Chat) accept it. */
  text: string;
  status: HealthStatus;
  previous: HealthStatus;
  failing: string[];
  numbers: Record<string, number | null>;
  at: string;
}
export interface OpsAlerterOptions {
  url?: string;
  read?: () => Promise<OpsHealthRow>;
  /** The voice numbers, read after `read`; null or an error = unknown, which changes no other check. */
  readVoice?: () => Promise<VoiceOpsRow | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  everyMs?: number;
  repeatDownMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
  /** Where the alert state lives; default the shared ops_alert_state row. */
  state?: AlertStateStore;
}

/** One check's view of the alert state. sinceSentMs is Infinity when no alert was ever sent. */
export interface AlertState { reported: HealthStatus; pending: HealthStatus | null; sinceSentMs: number }
export interface AlertStateStore {
  /** Claims this check; null when the check is not due (or another replica owns it). */
  claim(everyMs: number): Promise<AlertState | null>;
  setPending(pending: HealthStatus | null): Promise<void>;
  markSent(status: HealthStatus): Promise<void>;
}

/** Per-process state: the original behaviour, and the fallback when the shared row cannot be reached. */
export function memoryAlertState(now: () => number = Date.now): AlertStateStore & { mirror(state: AlertState): void } {
  // A healthy start is not news; a deploy that starts unhealthy alerts on the first check.
  let reported: HealthStatus = 'ok';
  /** A non-down status seen once, waiting for a second consecutive check before it is sent. */
  let pending: HealthStatus | null = null;
  let lastSentAt = -Infinity;
  let lastCheckAt = -Infinity;
  return {
    async claim(everyMs) {
      if (now() - lastCheckAt < everyMs) return null;
      lastCheckAt = now();
      return { reported, pending, sinceSentMs: now() - lastSentAt };
    },
    async setPending(next) { pending = next; },
    async markSent(status) { reported = status; pending = null; lastSentAt = now(); },
    mirror(state) {
      reported = state.reported; pending = state.pending;
      lastSentAt = now() - state.sinceSentMs; lastCheckAt = now();
    },
  };
}

const STATUSES: readonly HealthStatus[] = ['ok', 'degraded', 'down'];
const status = (value: unknown, fallback: HealthStatus | null) => (STATUSES.includes(value as HealthStatus) ? value as HealthStatus : fallback);

/**
 * The shared ops_alert_state row (worker role, raw SQL, database clock). claim() takes the check only
 * when the last one is at least everyMs old (1 s tolerance) and stamps a fresh token; writes are fenced
 * by that token, so a replica that lost its check cannot overwrite a newer one.
 */
export function dbAlertState(db: () => Pick<PrismaClient, '$queryRaw' | '$executeRaw'> = getWorkerPrisma): AlertStateStore {
  let token: string | null = null;
  return {
    async claim(everyMs) {
      const gapMs = Math.max(0, Math.round(everyMs) - 1000);
      const rows = await db().$queryRaw<{ reported: string; pending: string | null; token: string; since_sent_ms: number | null }[]>`
        UPDATE ops_alert_state SET last_check_at = clock_timestamp(), check_token = gen_random_uuid(), updated_at = NOW()
        WHERE id AND (last_check_at IS NULL OR last_check_at <= clock_timestamp() - ${gapMs}::int * interval '1 millisecond')
        RETURNING reported, pending, check_token::text AS token,
          (EXTRACT(EPOCH FROM (clock_timestamp() - last_sent_at)) * 1000)::float8 AS since_sent_ms`;
      const row = rows[0];
      if (!row) { token = null; return null; }
      token = row.token;
      return { reported: status(row.reported, 'ok')!, pending: status(row.pending, null),
        sinceSentMs: row.since_sent_ms == null ? Infinity : Number(row.since_sent_ms) };
    },
    async setPending(pending) {
      if (!token) return;
      const updated = await db().$executeRaw`UPDATE ops_alert_state SET pending = ${pending}, updated_at = NOW() WHERE id AND check_token = ${token}::uuid`;
      if (updated === 0) throw new Error('alert check lost');
    },
    async markSent(reported) {
      if (!token) return;
      // Zero rows: this check took longer than everyMs and another replica claimed the next one. The
      // alert went out but is not recorded; throwing makes save() log it (the next check may repeat it).
      const updated = await db().$executeRaw`UPDATE ops_alert_state SET reported = ${reported}, pending = NULL, last_sent_at = clock_timestamp(), updated_at = NOW()
        WHERE id AND check_token = ${token}::uuid`;
      if (updated === 0) throw new Error('alert check lost');
    },
  };
}

/** https only (http only to a loopback host, for local testing); anything else disables the hook. */
export function alertWebhookUrl(raw: string | undefined): URL | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url;
  } catch { /* fall through */ }
  return null;
}

/** Names of the checks that are not healthy. */
export function failingChecks(health: DeepHealth, thresholds = healthThresholds()): string[] {
  const { checks } = health;
  const failing: string[] = [];
  if (!checks.appDb) failing.push('appDb');
  if (checks.ops !== 'ok') failing.push('ops');
  if (checks.worker && !checks.worker.ok) failing.push('worker');
  if (checks.queue?.oldestDueS != null && checks.queue.oldestDueS > thresholds.oldestDueDegradedS) failing.push('queue');
  if (checks.queue && checks.queue.failed1h > thresholds.failedJobsDegraded) failing.push('jobs');
  if (checks.intents && checks.intents.unknown > thresholds.unknownIntentsDegraded) failing.push('intents');
  if (checks.intents && checks.intents.stuckDispatching10m > thresholds.stuckDispatchingDegraded) failing.push('dispatching');
  if (checks.webhooks && checks.webhooks.unprocessed15m > 0) failing.push('webhooks');
  if (checks.voice !== 'unknown') failing.push(...voiceFailures(checks.voice));
  return failing;
}

export function alertPayload(health: DeepHealth, previous: HealthStatus, at: Date): OpsAlertPayload {
  const { checks } = health;
  const failing = failingChecks(health);
  const voice = checks.voice === 'unknown' ? null : checks.voice;
  return {
    source: 'bodhinox-worker',
    text: `Bodhinox operations: ${health.status} (was ${previous})${failing.length ? `; failing: ${failing.join(', ')}` : ''}`,
    status: health.status,
    previous,
    failing,
    numbers: {
      workerAgeS: checks.worker?.ageS ?? null,
      pendingDue: checks.queue?.pendingDue ?? null,
      oldestDueS: checks.queue?.oldestDueS ?? null,
      expiredLeases: checks.queue?.expiredLeases ?? null,
      failed1h: checks.queue?.failed1h ?? null,
      unknownIntents: checks.intents?.unknown ?? null,
      stuckDispatching10m: checks.intents?.stuckDispatching10m ?? null,
      unprocessedWebhooks15m: checks.webhooks?.unprocessed15m ?? null,
      voiceActiveLines: voice?.activeLines ?? null,
      voiceRecordsAgeS: voice?.readToAgeS ?? null,
      voiceUnconfirmed1h: voice?.unconfirmed1h ?? null,
      voiceUnseen1h: voice?.unseen1h ?? null,
      voiceIndiaBlock1h: voice?.indiaBlock1h ?? null,
      voiceBusy1h: voice?.busy1h ?? null,
      voiceStuck: voice?.stuck ?? null,
    },
    at: at.toISOString(),
  };
}

export function createOpsAlerter(options: OpsAlerterOptions = {}) {
  const url = alertWebhookUrl(options.url ?? process.env.OPS_ALERT_WEBHOOK_URL);
  const read = options.read ?? (() => readOpsHealth(getWorkerPrisma()));
  const readVoice = options.readVoice ?? (async () => readVoiceOps(getWorkerPrisma()));
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const everyMs = options.everyMs ?? 60_000;
  const repeatDownMs = options.repeatDownMs ?? 15 * 60_000;
  const timeoutMs = options.timeoutMs ?? 5000;
  const log = options.log ?? ((message: string) => console.error(message));
  const shared = options.state ?? dbAlertState();
  /** Mirror of the last shared state this replica saw; used only while the shared row is unreachable. */
  const local = memoryAlertState(now);
  /** An alert went out from the local mirror; the next shared check records it first. */
  let dirty = false;
  let running = false;
  /** This replica's last claim attempt: no shared-row write more often than every half check. */
  let lastAttemptAt = -Infinity;

  async function save(write: () => Promise<void>) {
    try { await write(); } catch { log('[ops] alert state not saved'); }
  }

  async function tick(): Promise<AlertTickResult> {
    if (!url) return 'disabled';
    if (running || now() - lastAttemptAt < everyMs / 2) return 'skipped';
    running = true;
    lastAttemptAt = now();
    try {
      let store: AlertStateStore = shared;
      let state: AlertState | null;
      try {
        state = await shared.claim(everyMs);
        if (state) {
          if (dirty) {
            // Record what the fallback sent, so this check compares against it (one evaluation).
            // Only when that send is newer than the shared one: another replica may have reported
            // since, and the stale local state must not overwrite it.
            const mine = await local.claim(0);
            if (mine && mine.sinceSentMs < state.sinceSentMs) {
              if (mine.reported !== state.reported) await save(() => shared.markSent(mine.reported));
              state = { reported: mine.reported, pending: null, sinceSentMs: mine.sinceSentMs };
            }
            dirty = false;
          }
          local.mirror(state);
        }
      } catch {
        store = local;
        state = await local.claim(everyMs);
      }
      if (!state) return 'skipped';
      // The worker is running this code, so its database being reachable is the app-DB signal here.
      const ops = await read().catch(() => 'unavailable' as const);
      const health = evaluateOpsHealth(true, ops, undefined, undefined, await readVoice().catch(() => null));
      const changed = health.status !== state.reported;
      const repeat = health.status === 'down' && state.sinceSentMs >= repeatDownMs;
      if (!changed && state.pending !== null) { await save(() => store.setPending(null)); if (store === shared) await local.setPending(null); }
      if (!changed && !repeat) return 'unchanged';
      if (changed && health.status !== 'down' && state.pending !== health.status) {
        await save(() => store.setPending(health.status));
        if (store === shared) await local.setPending(health.status);
        return 'held';
      }
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(alertPayload(health, state.reported, new Date(now()))),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
        if (!response.ok) throw new Error('alert webhook rejected');
      } catch {
        // Keep the old state so the next check retries; never log the URL or the response.
        log('[ops] alert delivery failed');
        return 'failed';
      }
      await save(() => store.markSent(health.status));
      if (store === shared) await local.markSent(health.status);
      else dirty = true;
      return 'sent';
    } finally { running = false; }
  }
  return { enabled: !!url, tick };
}
