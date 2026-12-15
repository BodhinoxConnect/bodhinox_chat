# Two replicas of web and worker

v1.1-a made the last per-process piece of worker state (the ops alert hook) shared, so web and worker can each run two replicas. Owner action; do it about one week after v1.1-a is live and quiet.

## Before

- **Connections:** each replica opens up to `DB_POOL_SIZE` (default 10) connections per database role it uses. Web uses the app, auth and worker roles; the worker uses the worker and app roles. Budget `DB_POOL_SIZE x replicas x 3 roles` per service and keep the total of both services well under Postgres `max_connections` (`SHOW max_connections;` as the owner). With 2 web + 2 worker replicas at the default that is up to 120 + 120. Lower `DB_POOL_SIZE` (for example to 6) before raising replicas if the total is close.
- The worker's `WORKER_CONCURRENCY` must stay below `DB_POOL_SIZE`.

## What is shared (safe with any number of replicas)

- Job claims and leases (`FOR UPDATE SKIP LOCKED`, lease fencing), so a job runs on one replica at a time.
- Scheduling: every sweep queues with a time-bucketed dedupe key (`ON CONFLICT(dedupe_key)`); `worker_schedule_state` keeps the last cron minute. Proven by `src/lib/jobs/two-schedulers.integration.test.ts`.
- WhatsApp send pacing per number (`whatsapp_send_pacing`, database clock), including the fixed 20/s cap for phone-app numbers.
- Ops alert state (`ops_alert_state`): one replica owns each 60 s check; one alert per change.
- Login, sign-up, booking and shop rate limits (`auth_rate_limits`).
- Outbound intents and inbound stage checkpoints.

## What stays per process, and why it is acceptable

- 5-second session cache, anonymous shop-page burst limit in the proxy, JWKS, plan and AI caches: short-lived caches; a second replica only means one more cache miss.
- The in-memory request buckets in `src/lib/rate-limit.ts` (send, broadcast, public API, AI, deep health): each replica counts on its own, so the effective limit is up to twice as high with two web replicas. Acceptable for now; moving the public API limit onto `auth_rate_limits` is the named follow-up (docs/runbooks/alerts.md).
- Worker health: `crm_ops_health()` uses the freshest heartbeat, so one dead replica out of two does **not** alert. Watch the Railway service for a crashed replica; an alert for it is not built.

## Change

1. Railway → web service → Settings → Replicas = 2. Deploy.
2. Railway → worker service → Settings → Replicas = 2. Draining time stays at least `WORKER_DRAIN_MS`.

## Checks after the change

- `/api/health` 200 from repeated requests; deep check `worker.ok`, queue draining.
- `SELECT worker_id, beat_at FROM worker_heartbeats ORDER BY beat_at DESC;` shows two recent workers.
- `SELECT * FROM ops_alert_state;`: `last_check_at` moves about once a minute, not twice.
- Send a small campaign: its pace matches `WHATSAPP_BULK_SENDS_PER_SECOND`, no duplicate sends.
- `SELECT type, dedupe_key, count(*) FROM jobs WHERE created_at > now() - interval '1 hour' AND dedupe_key IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1;` returns nothing (the unique key makes this a sanity check).

## Back to one replica

Set Replicas = 1 on the service and redeploy. Nothing to clean up: all shared state stays valid with one replica.
