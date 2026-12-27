# Runbooks

Operational procedures for the pilot and the release. Each runbook names its detection signal (deep health field, platform console page or alert), impact, immediate steps, verification, customer communication and follow-up. They use env var names only.

| Runbook | Use when | Detection | Requirement ids |
|---|---|---|---|
| [incident-response.md](incident-response.md) | Anything SEV1–SEV3; start here | any alert | OPS-01, SEC-03 |
| [status-page.md](status-page.md) | Telling customers about an outage; incident emails not arriving | any SEV1 or SEV2; console Status page | OPS-01 |
| [alerts.md](alerts.md) | Setting up or reading monitors | `/api/health`, deep check, `OPS_ALERT_WEBHOOK_URL` | OPS-01 |
| [delayed-jobs.md](delayed-jobs.md) | Worker not beating, backlog, stuck leases, reminder lag | deep `worker.ok`, `queue.*`, `webhooks.unprocessed15m`; console Health | OPS-01, OPS-02 |
| [provider-outage.md](provider-outage.md) | Meta, Razorpay, Zoom, Shiprocket, SMTP or S3 is down | deep `webhooks.unprocessed15m`, `intents.unknown`; console Integration health | OPS-01, WA-01, PAY-02 |
| [template-rejected.md](template-rejected.md) | A WhatsApp template is rejected | template status webhook, template list | WA-04 |
| [token-revocation.md](token-revocation.md) | A provider token is revoked or a secret rotates | number health `token`, Instagram `token_invalid` | WA-01, IG-01, ADS-01, APT-05, TEN-03 |
| [custom-role-lockout.md](custom-role-lockout.md) | A member lost a page or button because of a custom role | member or owner request | SEC-03 |
| [delayed-payments.md](delayed-payments.md) | Paid but unsettled orders, `unknown` intents, billing items | Payments → Exceptions, deep `intents.unknown`, console reconciliation | PAY-01..03, BIL-02 |
| [refunds.md](refunds.md) | Refund questions, partial refunds, chargebacks | Payments → Exceptions | PAY-03, COM-05 |
| [voice-line.md](voice-line.md) | AI calling lines, our own and those of customers: connect, test, pause, give a number back, calls not confirmed; calls the AI makes: set up, stop all dialling, unclear and busy ones | Voice health; console Billing reconciliation (`line_*`); customer request | - |
| [voice-wallet.md](voice-wallet.md) | The prepaid balance of AI phone calls: price, monthly price of a number, free credit, refunds, missing top-ups, chargebacks | console Billing reconciliation (`topup_*`, `wallet_*`, `line_rent_unpaid`); customer request | BIL-02 |
| [voice-pilot.md](voice-pilot.md) | A pilot customer with AI phone calls: before the start, every day and week, the pilot figures, stopping calls, a complaint, a breach of call data, a lost wish for no more calls | Voice health, tabs Pilot and Complaints; `opt_out_lost`, `opt_out_no_number` in the logs; customer, phone company or authority | - |
| [oversell.md](oversell.md) | A paid order has no stock | `late_payment_no_stock` exception | COM-02, PAY-02 |
| [data-requests.md](data-requests.md) | Export, deletion or end-customer privacy requests | owner or customer request | SEC-01, SEC-04 |
| [backup-restore.md](backup-restore.md) | Backups, restore drills, restore to production | owner schedule | OPS-01 |
| [release-rollback.md](release-rollback.md) | A release must be rolled back | SEV1/SEV2 after deploy | OPS-01, OPS-03 |
| [staging.md](staging.md) | Creating or running the staging environment; a staging send was refused | STAGING pill, `[boot] refused`, `Refused before sending` | OPS-03 |
| [two-replicas.md](two-replicas.md) | Running two web and two worker replicas | owner plan | OPS-01 |
| [region-move.md](region-move.md) | Moving production to Railway's Singapore region | owner plan | OPS-01 |

Related: [release checklist](../release/release-checklist.md), [pilot plan](../release/pilot-plan.md), [feature flags](../release/feature-flags.md), [Railway deployment](../deployment/railway.md).
