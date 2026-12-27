# Alerts and health monitoring

Requirement ids: OPS-01. Env var names only; no secrets, tenant ids or customer content belong in this file or in incident notes.

**Primary alert: external uptime monitor (owner sets up; owner-pending).**
1. Monitor A: `GET https://<app>/api/health` every 1 min; alert on non-200 or 2 consecutive timeouts. This is also Railway's healthcheck path; enable Railway deploy-failure notifications for web and worker.
2. Monitor B (needs a monitor that supports a custom request header): `GET https://<app>/api/health?deep=1` with header `Authorization: Bearer <HEALTH_TOKEN>` every 1–5 min. Alert on HTTP 503 (`down`), on a body containing `"status":"degraded"` for 10 minutes, and on a body without `"checks"` (a wrong or missing token, or a rollback to code without deep mode, returns the plain `{"status":"ok"}`). Never put the token in the URL; the route ignores it there.
3. Set `HEALTH_TOKEN` on the web service (random, ≥ 32 characters, e.g. `openssl rand -hex 32`). The web service also needs `PLATFORM_DATABASE_URL`, otherwise the deep body says `"ops":"unconfigured"` and stays `degraded`. Setting `PLATFORM_DATABASE_URL` on web also turns the platform admin console on (unsetting it is how docs/deployment/railway.md turns the console off), so enabling deep health is an explicit owner decision about the console too.

**Secondary: worker alert hook.** Set `OPS_ALERT_WEBHOOK_URL` (https) on the **worker** service, e.g. a Slack/Google Chat incoming webhook (the payload has a `text` field) or any JSON receiver. It posts when the status changes and every 15 min while `down`. A change to `degraded` or `ok` is posted only after it holds for two consecutive checks (about 2 minutes), so a backlog hovering at the threshold does not flap; `down` is posted at once. The state is shared in `ops_alert_state` (v1.1-a): one worker replica owns each 60-second check, so a change is posted once however many replicas run, and a restart remembers an open `down`. If the database cannot be reached, each replica checks with its own copy of the last state it saw so an alert still goes out; after such an outage each replica may post one extra alert. Inspect with `SELECT * FROM ops_alert_state;` as the owner. It cannot report the worker's own death or a dead database: Monitor B covers those.

**Fields → meaning → runbook**

| Field | Status effect (deep check and alert hook) | Go to |
|---|---|---|
| `checks.appDb=false` | down: app DB unreachable (also plain `/api/health` 503) | incident-response (SEV1) |
| `checks.worker.ok=false` | down: no heartbeat for > 90 s | delayed-jobs §worker not beating |
| `checks.queue.oldestDueS` > 300 | degraded: backlog | delayed-jobs |
| `checks.queue.expiredLeases` > 0 for long | informational only (no status change): stuck lease | delayed-jobs §stuck lease |
| `checks.queue.failed1h` > `HEALTH_FAILED_JOBS_DEGRADED` (0) | degraded (failing check `jobs`): jobs that exhausted retries in the last hour; clears an hour after the last failure | delayed-jobs §failed jobs |
| `checks.intents.unknown` > 0 | degraded: ambiguous provider send | delayed-payments / provider-outage (reconcile, never re-send) |
| `checks.intents.stuckDispatching10m` > `HEALTH_STUCK_DISPATCHING_DEGRADED` (0) | degraded (failing check `dispatching`): a send claimed by the worker more than 10 minutes ago that never finished; it may or may not have gone out | provider-outage (reconcile, never re-send blindly) |
| `checks.webhooks.unprocessed15m` > 0 | degraded: inbound receipts 15 min–24 h old not processed (also when their job already exhausted to `failed`) | delayed-jobs, provider-outage |
| `checks.ops` = `unavailable` | degraded: ops query failed or > 2 s (its counts use the partial indexes from `20261113090400`..`090600`) | check DB load; incident-response |
| `checks.migrations.latest` | compare with the release's newest migration after deploy | release-rollback |
| `checks.voice` = `unknown` | none: the voice query failed or took over 1 s (or the migration `20270411211000` is not there yet). The other checks are not affected, but no voice alert can come | check DB load; compare `checks.migrations.latest` |
| `checks.voice.activeLines` > 0 and `readToAgeS` > 900 or null (300 to 420 is normal) | degraded (failing check `voice_provider_check`): calls cannot be confirmed, because Plivo cannot be reached or a backlog of records is unread | Voice health page for the error word; voice-line |
| `checks.voice.unconfirmed1h` > 0 | degraded (`voice_unconfirmed`): a phone call became "not confirmed". Plivo does not know it, or says nobody answered a call for which we have a conversation. A call the AI made that failed before anybody answered is not counted. Either an invented call or broken matching | voice-line §repair |
| `checks.voice.unseen1h` > 0 | degraded (`voice_unseen`): Plivo has a call we should have a record of, and we have none. A customer called | Voice health page, "calls we missed"; voice-line |
| `checks.voice.indiaBlock1h` > 0 | degraded (`voice_india_block`): Plivo ended a call to one of our lines with code 4590, because its media left India | plan decision 10: consider LiveKit Scale |
| `checks.voice.busy1h` > 0 | degraded (`voice_busy`): callers were turned away with `platform_busy` (browser test calls are not counted) | raise the provider limits first, then ours |
| `checks.voice.stuck` > 0 | degraded (`voice_stuck`): a call is still open 5 minutes after the sweep should have closed it | delayed-jobs (`voice.calls_sweep`) |
| `checks.memory.web.ok=false` / `checks.memory.worker.ok=false` | degraded: memory use at or above `MEMORY_DEGRADED_PCT` (85) | see Memory below |

**Memory (v1.1-b).** The deep response carries `checks.memory = { web: { pct, ok } | null, worker: { pct, ok } | null }`. `pct` is the larger of the V8 heap in use against its limit (`NODE_MAX_OLD_SPACE_MB`, else Node's default) and the resident size against the container limit (`MEMORY_LIMIT_MB`, else what the container reports; none on an unconstrained host). `web` is the answering web instance; `worker` is the highest value among worker beats newer than 90 s (`crm_ops_worker_memory_pct()`, null until the `20270204100100_worker_heartbeat_memory` migration and a new worker are live). A value at or above `MEMORY_DEGRADED_PCT` (default 85) makes the status `degraded`, never `down`; null is fine. When it stays high: compare with Railway's memory graph, look for a growing heap after a deploy (roll back if it started with a release), and raise the service memory limit with `NODE_MAX_OLD_SPACE_MB` about 75% of it. The worker alert hook does not include memory yet (follow-up after v1.1-a).

**Voice (ca1-d).** The numbers come from `crm_ops_voice()` in their own query with a 1 s limit, and voice is always `degraded`, never `down`: a voice problem must not restart the app. The four middle checks (`unconfirmed1h`, `unseen1h`, `indiaBlock1h`, `busy1h`) look at the last hour and clear by themselves; the console page Voice health keeps the 7-day counts and the problem list. Two known limits:
- **An open `degraded` hides a new cause.** The hook posts only when the status changes. While `voice_provider_check` is open, no other `degraded` cause is announced, a queue problem included; `down` still is. So when `voice_provider_check` is open, look at the full deep health check, not only at the message.
- `voice_unconfirmed` counts from the end of the call. After a long Plivo outage, older calls are judged late and raise no alert: look at Voice health once `readToAgeS` is small again.

**Calling balance (ca3-a).** It has no health check of its own. A `voice.wallet` or `voice.topup` job that ran out of tries counts in `checks.queue.failed1h`. Everything else waits as an item in the console, Billing reconciliation, and raises no alert: look there every day. What to do: [voice-wallet.md](voice-wallet.md).

Error tracking (v1.1-b, off by default: `ERROR_TRACKING_ENABLED` with `ERROR_TRACKING_DSN`, see docs/deployment/railway.md). Later option (not built): OpenTelemetry traces.

Known limit (rate limiting): `src/lib/rate-limit.ts` buckets (send, broadcast, public API, AI, deep health) are an in-memory `Map` per process: they reset on every deploy/restart and each replica has its own. The login/sign-up/booking/shop limits are durable (`auth_rate_limits`, proven by `src/lib/rate-limit.auth.integration.test.ts`). Smaller option named, not built: move the public API limit onto the `auth_rate_limits` pattern when a second web replica is planned.
