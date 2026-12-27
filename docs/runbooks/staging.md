# Staging environment

A second Railway environment that runs the same code as production against its own empty database, its own Meta test app and number, and Razorpay test keys. It sends only to approved test recipients. Built in v1.1-a; creating the environment is an owner action.

**Detection that you are on staging:** an amber **STAGING** pill at the top of every page (login included), `robots.txt` disallows everything, and every response through the proxy carries `X-Robots-Tag: noindex, nofollow`.

## Create it (owner, once)

1. Railway → project → **New environment** `staging` (empty, not a fork of production's variables).
2. Add a **new PostgreSQL** service in the staging environment. Never restore, copy or fork the production database into it.
3. Deploy the web and worker services from the same GitHub repository and branch in the staging environment. Give web its own domain (for example `staging.app.bodhinoxconnect.in` or the Railway domain).
4. Create the database roles and schema with the staging owner URL, from your own machine (never the production GitHub environment or its `MIGRATION_DATABASE_URL` secret):
   ```
   MIGRATION_DATABASE_URL=<staging owner URL> npm run db:roles
   MIGRATION_DATABASE_URL=<staging owner URL> npm run db:migrate
   ```
   `db:roles` also reads the role-password variables, as for production onboarding (docs/deployment/railway.md); use new passwords for staging.
   Run these with `APP_ENV=staging` and `PRODUCTION_DATABASE_HOSTS` set in the same shell as well: `db:migrate` (prisma.config.ts), `db:roles` and `db:preflight` then refuse a `MIGRATION_DATABASE_URL` on a production host before connecting. Without `APP_ENV=staging` in that shell nothing checks the host, so read the URL twice.
   Repeat `npm run db:migrate` the same way after every release that adds a migration. There is no staging migration workflow (smaller option if wanted later: an `environment` input on `.github/workflows/migrations.yml`).
5. Variables on **both** staging services, in addition to the usual ones (`DATABASE_URL`, `AUTH_DATABASE_URL`, `WORKER_DATABASE_URL` pointing at the staging database, its own `JWT_*`/encryption keys, `NEXT_PUBLIC_APP_URL` = the staging domain):
   - `APP_ENV=staging`. Any value other than unset, empty or `production` means staging, so a typo still turns the guards on.
   - `STAGING_ALLOWED_RECIPIENTS`: comma list. Digits = a phone (`+91 98765 43210` matches `919876543210`), for WhatsApp and for the calls the AI makes; an address with `@` = one email; `@example.com` = a whole email domain; `ig:<id>` = an Instagram user id; `ig:comments` = allow Instagram comment replies; anything else = an exact id (a WhatsApp BSUID). Empty = staging refuses every send.
   - `PRODUCTION_DATABASE_HOSTS`: comma list of production database hosts, `host` or `host:port` (the public proxy host and port of the production Postgres, for example `xxx.proxy.rlwy.net:12345`, and its private name if you ever use it). Staging refuses to start when this is unset, and refuses any database URL whose host matches it. Update it if production's database moves (see [region-move.md](region-move.md)).
   - Meta: the staging Meta **test app** id/secret, its own webhook verify token and app secret, and a Meta test number. Razorpay: `rzp_test_` keys only (payment links and platform billing). SMTP: any provider; staging mails only allowed addresses.
6. Leave Shiprocket, Delhivery, Shopify, WooCommerce, Zoom, Google Sheets, web push, customer webhooks and AI providers unconnected on staging. They have no staging guard. Plivo (`PLIVO_AUTH_ID`, `PLIVO_AUTH_TOKEN`) has no test keys, so staging ignores both: no call records are read and its webhook answers 503. Meta Ads may be connected: staging refuses every Meta Ads write (campaigns, ad sets, ads, status changes, audiences, uploads, conversion events) before Meta is called and allows only reads and the Page lead-webhook subscription.

## First boot

The worker and web each call `crm_claim_environment('staging')` at start (`src/lib/runtime/boot-guard.ts`, from `worker.ts` and `src/instrumentation.ts`). On an unmarked database with **no workspaces** it stamps `ops_environment` with `staging` and the service starts. On a database that already has workspaces (a copy of production) or is marked `production`, the service logs `[boot] refused` and exits with code 1. Production stamps its own database `production` at boot and is never stopped by the marker.

Owner SQL (staging owner URL):
```sql
SELECT * FROM ops_environment;                -- one row: staging, claimed_at
DELETE FROM ops_environment;                  -- reset (only on staging, e.g. after wiping the database)
```
Only the database owner can read or change the row; the app and worker roles reach it only through the function.

**Staging stamped `production` by mistake.** If a staging service ever boots with `APP_ENV` missing (and `NODE_ENV=production`), it stamps the staging database `production`; once `APP_ENV=staging` is back, staging refuses to start. Fix the variable first, then, with the staging owner URL, after checking with `SELECT current_database()` and the host that this really is the staging database:
```sql
UPDATE ops_environment SET env = 'staging';   -- staging database only, never production
```
(`DELETE FROM ops_environment` also works, but only re-claims while the database has no workspaces.)

## What a refused send looks like

- WhatsApp and Instagram sends to an unlisted recipient fail before Meta is called with `StagingSendRefusedError` (`Staging refuses this whatsapp send`). The outbound intent is `failed` with `Refused before sending`, never `unknown`, so nothing lands in "needs review". The message shows as failed in the inbox or campaign.
- Instagram comment replies (private or public) need `ig:comments` in the list.
- Emails (verification, invites, password reset, digests) to an unlisted address fail like an SMTP failure (`email_delivery_failed`).
- Meta Ads writes are refused the same way (`Staging refuses this Meta Ads send`); conversion events through their intent are `failed`.
- Razorpay with a live key: the call is refused as `auth` before any request; platform billing stays off unless the key starts with `rzp_test_`.

## Never

- Restore production data into staging, or point a staging variable at the production database.
- Put production Meta, Razorpay live or SMTP-to-customers credentials on staging.
- Set `APP_ENV` on a production service.
