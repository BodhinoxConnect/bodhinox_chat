# Moving production to the Singapore region

Owner action, planned once staging and two replicas are proven. Moves Postgres, worker and web to Railway's Singapore region (closer to Indian customers and to Meta's Asia endpoints). Rehearse it on staging first.

## Before (a day ahead)

1. Announce a maintenance window (about 30 minutes, low-traffic hours, IST night). Customers' webhooks from Meta are retried for hours, so inbound messages are delayed, not lost.
2. Take a fresh backup and run a restore drill ([backup-restore.md](backup-restore.md)) so the restore path is known to work this week.
3. Create a rollback tag on `main` (`git tag live-before-region-move-<date>`).
4. Note the current database hosts (public proxy host:port) and all `*_DATABASE_URL` values.

## Move

1. **Pause sending:** set the worker's Replicas to 0 (the queue keeps everything; leases return).
2. **Postgres:** create the new Postgres service in Singapore; restore the backup into it (`pg_dump`/`pg_restore` as the owner, per backup-restore.md); run `npm run db:roles` with its owner URL only if roles are missing, then `npm run db:migrate` (nothing pending is expected).
3. **Worker:** change the worker's region to Singapore; update `DATABASE_URL`, `WORKER_DATABASE_URL` to the new database; Replicas back to 1 (or 2). It stamps `ops_environment` `production` on boot.
4. **Web:** change the web region to Singapore; update `DATABASE_URL`, `AUTH_DATABASE_URL`, `WORKER_DATABASE_URL` (and `PLATFORM_DATABASE_URL` if set). Update `MIGRATION_DATABASE_URL` in the GitHub `production` environment.
5. **Staging:** update `PRODUCTION_DATABASE_HOSTS` on both staging services to the new production host (keep the old one listed until the old database is deleted).

## Verify

- `/api/health` 200; deep check `migrations.latest` equals the latest migration, `worker.ok`, queue draining, `webhooks.unprocessed15m` falls to 0.
- As the owner: `SELECT * FROM ops_environment;` shows `production`; row counts of `accounts`, `messages` and `jobs` match the backup.
- Send a test message from a connected number and receive a reply; open the inbox.

## Rollback

Point the services back at the old database (still running, untouched) and set their region back; redeploy. Messages received on the new database during the window must then be re-synced by hand, so decide within the window. Delete the old database only after a week without issues.
