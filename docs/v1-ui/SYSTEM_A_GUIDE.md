# V1 UI change — System A runbook (for Claude on System A)

You are Claude Code on **System A**. Your job: bring the V1 UI redesign into `main`, **one module at a time,
backend first, then UI**, without losing any feature and without merge conflicts.
Follow this file top to bottom. Keep the progress table (section 9) updated in your replies.

Repository: `UDAY368/bodhinox_chat` (GitHub is the only shared state with System B).
Read first: `CLAUDE.md`, `AGENTS.md`, `docs/two-system-workflow.md` section 10.

---

## 0. Where the UI comes from

System B pushed three **reference branches**. They are snapshots, **never merged into main**:

| Branch | Built on | Contains |
|---|---|---|
| `origin/V1_UI_Change_P1` | `main` at `fc82896c` | Shell + UI kit, Inbox, Contacts, Home, Campaigns/Templates, Ads/Commerce, Settings/AI, demo data, message delivery times |
| `origin/V1_UI_Change_P2` | P1 | + Khaga Support messenger and console Support inbox (UI **and** backend) |
| `origin/V1_UI_Change_P3` | P2 | + ManyChat-style Automation section and flow builder (frontend only) |

Each is one commit on its parent, so:
- what P1 changes vs main: `git diff origin/main origin/V1_UI_Change_P1`
- what P2 adds: `git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2`
- what P3 adds: `git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3`

Extra notes for each module are in `docs/v1-ui/HANDOFF.md` on any of the three branches:
`git show origin/V1_UI_Change_P3:docs/v1-ui/HANDOFF.md`

---

## 1. Golden rules (never break these)

1. **Never** merge, rebase onto, or cherry-pick a whole `V1_UI_Change_*` branch into main. Copy files and hunks only.
2. **Never** push to `main`, never force-push, never `--no-verify`.
3. Every branch starts from a **fresh** `origin/main` (`git fetch origin` first).
4. One module = its own branch(es) and PR(s). Before editing, list open PRs and check for overlapping files:
   `gh pr list --state open --json number,title,headRefName,files`
5. Migrations: **additive only**, timestamp **later than main's newest** migration at the time you create it.
   Never edit a migration that is already in main.
6. Tenancy, security, durability rules in `CLAUDE.md` always win over "make the UI work".
   Every domain query inside `withTenant`; role from active membership; CSRF/origin checks on mutations.
7. Shared files are **never copied whole** (main may be newer). Take only the hunks this module needs:
   `messages/*.json`, `src/types/index.ts`, `prisma/schema.prisma`, `prisma/schema-inventory.json`,
   `src/app/studio.css`, `src/components/ui/*`, `src/components/layout/*`, `docs/*`.
8. Module-only files (listed per module below) may be taken whole with
   `git checkout origin/V1_UI_Change_P1 -- <path>`, then reviewed.
9. Before every push: `npm run typecheck`, `npm run lint`, `npm run test:all:local`, `npm run build`.
   While building, run only the tests for files you touched.
10. Update `docs/architecture/bodhinox-functionality.md` (feature inventory) and `docs/deployment/railway.md`
    (runbook) in the same PR when behaviour changes.
11. Use the UDAY368 `gh` token. Commit messages end with the Co-Authored-By line from your system reminder.
12. **Stop and ask the user** before: merging any PR, deleting data or branches, changing a deployed
    migration, or anything this file does not cover. Pushing a feature branch and opening a PR is allowed.

---

## 2. Standard recipe (used by every module)

### 2a. Backend PR (only if the module needs backend)
```powershell
git fetch origin
git switch -c <backend-branch> origin/main
```
1. Build what the module's **Backend** list says. The old UI must keep working (main never breaks).
2. New migration: `prisma/migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql`, timestamp later than
   `git ls-tree --name-only origin/main prisma/migrations/ | sort | tail -1`.
   Update `prisma/schema.prisma` and `prisma/schema-inventory.json` to match.
3. Tests: tenancy (another account cannot read/write), durability (no double-send, queued before ack),
   role checks, and the happy path. Add the route to `src/app/api/cross-tenant.routes.integration.test.ts` if it is a new route.
4. Checks (rule 9), docs (rule 10), commit, `git push -u origin <backend-branch>`, open PR.
5. Before merge: `git merge origin/main` into the branch, re-run checks. **Ask the user to merge.**

### 2b. UI PR (after the backend PR is merged)
```powershell
git fetch origin
git switch -c <ui-branch> origin/main
git checkout origin/V1_UI_Change_P1 -- <module-only paths>      # whole files
git diff origin/main origin/V1_UI_Change_P1 -- <shared file>     # read, then apply only needed hunks
git checkout -p origin/V1_UI_Change_P1 -- <shared file>          # interactive hunk pick (or edit by hand)
```
1. Locale strings: for each namespace the module uses, copy only those keys into all four
   `messages/en|es|ko|pt.json` (keep the files valid JSON and CRLF line endings).
2. Wire the UI to the real API from 2a (remove any placeholder/local-only data the backend now covers).
3. Fix the module's broken tests (listed per module) so they test the new UI, not delete coverage.
4. Run the app on `localhost:3100` with demo data and check the module in light, dark and 320px width.
5. Checks, docs, commit, push, PR, merge `origin/main`, re-check. **Ask the user to merge.**

### 2c. After each merge
- Mark the module done in section 9.
- Tell the user: "Module N merged — ask System B to rebuild the V1 branches on the new main."
- Confirm nothing was missed: every path in the module list now matches the branch, or differs on purpose:
  `git diff --stat origin/main origin/V1_UI_Change_P1 -- <module paths>` (expected: empty or only intended differences).

---

## 3. Module order and branch names

| # | Module | Source | Backend branch | UI branch |
|---|---|---|---|---|
| 1 | Shell and UI kit | P1 | — (none) | `feat/v1-m1-shell-ui-kit` |
| 2 | Inbox | P1 | `feat/v1-m2-inbox-backend` | `feat/v1-m2-inbox-ui` |
| 3 | Contacts and Pipelines | P1 | `feat/v1-m3-contacts-backend` (only if needed) | `feat/v1-m3-contacts-ui` |
| 4 | Home (Dashboard) | P1 | — | `feat/v1-m4-home-ui` |
| 5 | Campaigns and Templates | P1 | — (check) | `feat/v1-m5-campaigns-templates-ui` |
| 6 | Ads, Forms and Commerce | P1 | — (check) | `feat/v1-m6-ads-commerce-ui` |
| 7 | Settings, AI and channel pages | P1 | — (check) | `feat/v1-m7-settings-ai-ui` |
| 8 | Demo data (local only) | P1 | — | `feat/v1-m8-demo-data` |
| 9 | Khaga Support | P2 | `feat/v1-m9-khaga-support` (backend + UI together) | (same branch) |
| 10 | Automation and Flows | P3 | `feat/v1-m10-automation-backend-<part>` (several, see 7) | `feat/v1-m10-automation-ui` |
| 11 | Rules into Flows | — | `feat/v1-m11-rules-into-flows` | `feat/v1-m11-rules-ui` |

Module 1 must land first (every other module's UI uses its kit and layout). After that, modules 2–8 can go in
any order, one at a time. 9 and 10 come after P1 modules.

---

## 4. Modules from P1 (`origin/V1_UI_Change_P1`)

### Module 1 — Shell and UI kit → `feat/v1-m1-shell-ui-kit`
**Backend:** none. "Away" switch is stored per browser (`src/lib/presence-manual.ts`) — keep as is.
**Module-only files (take whole):**
```
src/components/layout/account-menu.tsx
src/components/layout/header.tsx            src/components/layout/header.test.tsx
src/components/layout/page-search.tsx       src/components/layout/page-search-navigation.test.ts
src/components/layout/section-tabs.tsx
src/components/layout/sections.ts           src/components/layout/sections.test.ts
src/components/layout/sidebar.tsx           src/components/layout/sidebar.test.tsx
src/components/ui/info-hint.tsx  src/components/ui/phone-frame.tsx  src/components/ui/rail-tip.tsx
src/components/ui/title-tooltips.tsx  src/components/ui/dropdown-menu.tsx  src/components/ui/select.tsx
src/components/ui/page-header.tsx  src/components/ui/design-kit.test.tsx
src/components/themed-toaster.tsx
src/components/notifications/notification-meta.ts  src/components/notifications/notifications-panel.tsx
src/app/(dashboard)/notifications/page.tsx
src/components/presence/presence-heartbeat.tsx  src/lib/presence-manual.ts
src/components/interactive/interactive-builder.tsx  src/components/interactive/interactive-preview.tsx
src/components/flows/phone-frame.tsx
src/app/(auth)/login/page.tsx
src/app/(dashboard)/dashboard-shell.tsx
```
**Shared (hunks only):** `src/app/studio.css` (slim scrollbars, tooltips, motion; skip the "Khaga Support launcher"
block — it belongs to module 9), `messages/*` namespaces `Sidebar`, `Header`, `LoginPage`, `Notifications`,
`Interactive`, `GatedButton`, `Validation`.
**Note:** `sections.ts` in P1 also adds Contacts tabs `/contacts/lists` and `/contacts/tags`. Those pages arrive in
module 3: either bring those two tab lines in module 3, or land module 3's pages in the same PR. Do not ship tabs
that lead to a 404.
**Tests to fix:** `sections.test.ts`, `page-search-navigation.test.ts`, `sidebar.test.tsx`, `header.test.tsx`, `design-kit.test.tsx`.

### Module 2 — Inbox → `feat/v1-m2-inbox-backend`, then `feat/v1-m2-inbox-ui`
**Backend (`feat/v1-m2-inbox-backend`):**
1. Message delivery times. Re-create P1's migration with a **new later timestamp** (same SQL):
   `git show origin/V1_UI_Change_P1:prisma/migrations/20270110000000_message_delivery_times/migration.sql`
   Adds `messages.sent_at`, `delivered_at`, `read_at` (timestamptz, nullable).
   Take the matching hunks of `prisma/schema.prisma`, `prisma/schema-inventory.json`, `src/types/index.ts`
   (`sent_at/delivered_at/read_at` on the message type), and `src/lib/whatsapp/ingest.ts` +
   `src/lib/whatsapp/ingest.integration.test.ts` (status webhooks write the times; never move a time backwards).
   Add a `docs/deployment/railway.md` entry (migration, check after deploy, rollback).
2. Ask the user (do not decide alone): should **pinned chats** (now per browser, `pinned-chats.ts`) and the **Away
   switch** be saved per member in the database? If yes, add `conversation_pins` (account_id, user_id,
   conversation_id, pinned_at; FORCE RLS; unique per user+conversation; limit `PIN_LIMIT`) and an API
   under `/api/conversations/[id]/pin` with tenancy tests. If no, skip.
3. Check that existing APIs cover: create/delete labels and tags from the rail (role check on delete), lead stage
   change from the contact panel, assign menu, "stepped in" handling events. Add only what is missing.

**UI (`feat/v1-m2-inbox-ui`) — module-only files (take whole):**
```
src/components/inbox/**            (all 43 changed files, incl. ai-assessment/, ai-assist/, search/, saved-filters/,
                                    khaga-section.tsx = the Khaga AI panel, NOT Khaga Support)
src/components/settings/inbox-settings.tsx
src/components/settings/inbox/automation-pause-card.tsx
src/components/settings/inbox/working-hours-card.tsx
e2e/inbox-layout.spec.ts  e2e/inbox-premium.spec.ts
```
**Shared (hunks):** `messages/*` namespaces `Inbox`, `InboxSearch`, `inboxSettings`, `AiAssist`, `AiAssessment`,
`AiFallback`; `src/app/studio.css` Khaga AI answer animation.
**Tests to fix:** `inbox-parity.test.ts`, `search/inbox-search.test.tsx`, `short-ago.test.ts`, the two e2e specs.

### Module 3 — Contacts and Pipelines → `feat/v1-m3-contacts-ui` (+ `feat/v1-m3-contacts-backend` if needed)
**Backend check:** Lists tab and Tags tab need list/tag counts and bulk actions from existing APIs. If an API is
missing, add it in the backend branch with tenancy tests.
**Module-only files:**
```
src/app/(dashboard)/contacts/page.tsx  src/app/(dashboard)/contacts/lists/page.tsx  src/app/(dashboard)/contacts/tags/page.tsx
src/components/contacts/contact-columns.ts  src/components/contacts/instagram-facts.tsx
src/components/contacts/lead-score-cell.tsx  src/components/contacts/lists-tab.tsx  src/components/contacts/new-list-dialog.tsx
src/components/pipelines/deal-form.tsx
e2e/contacts-layout.spec.ts
```
**Shared:** `messages/*` `Contacts`, `Pipelines`, `Sales`; the two Contacts tab lines in `src/components/layout/sections.ts`.

### Module 4 — Home → `feat/v1-m4-home-ui`
**Backend:** none expected (WhatsApp health strip and checklist read existing data — verify).
**Module-only files:**
```
src/app/(dashboard)/dashboard/page.tsx
src/components/dashboard/**   (13 files: activity-feed, conversations-chart, home-checklist.test, onboarding-checklist(+test),
                               operations-panel(+test), pipeline-donut, quick-actions, response-time-chart,
                               template-carousel, whatsapp-health-strip(+test))
src/components/analytics/insights/campaigns-tab.tsx
src/components/appointments/contact-appointments-card.tsx
```
**Shared:** `messages/*` `Dashboard`, `Analytics`, `Appointments`, `AiInsights`.

### Module 5 — Campaigns and Templates → `feat/v1-m5-campaigns-templates-ui`
**Backend check:** "write a template from the campaign wizard" uses the existing template create API; template
library changes are in `src/lib/whatsapp/template-library*.ts` (code-only, no migration).
**Module-only files:**
```
src/app/(dashboard)/broadcasts/page.tsx  src/app/(dashboard)/broadcasts/new/page.tsx  src/app/(dashboard)/broadcasts/[id]/page.tsx
src/components/broadcasts/**   (11 files incl. new-broadcast-menu, use-sample-contact, wizard-preview(+test))
src/components/templates/**    (6 files incl. template-phone-preview)
src/lib/whatsapp/template-library.ts  src/lib/whatsapp/template-library.test.ts  src/lib/whatsapp/template-library-booking.ts
e2e/campaign-schedule.spec.ts
```
**Shared:** `messages/*` `Broadcasts`, `Templates`, `TemplateLibrary`, `AiCampaignAssistant`, `Marketing`.

### Module 6 — Ads, Forms and Commerce → `feat/v1-m6-ads-commerce-ui`
**Backend check:** ads referral count, lead forms panel, product message preview — confirm the data exists.
**Module-only files:**
```
src/app/(dashboard)/ads/page.tsx  src/app/(dashboard)/forms/page.tsx
src/components/ads/**   (8 files; ads-not-enabled.tsx is DELETED in P1 — delete it and remove its imports)
src/components/commerce/catalog/product-picker.tsx  src/components/commerce/catalog/send-product-dialog.tsx
src/components/commerce/catalogue-admin/product-form.tsx  src/components/commerce/catalogue-admin/product-message-preview.tsx
src/components/commerce/orders/new-order-dialog.tsx
e2e/ads.spec.ts
```
**Shared:** `messages/*` `Ads`, `Commerce`.

### Module 7 — Settings, AI and channel pages → `feat/v1-m7-settings-ai-ui`
**Backend check:** STOP/START consent keywords card and channel shortcuts use existing settings; verify.
**Module-only files:**
```
src/app/(dashboard)/settings/page.tsx  src/app/(dashboard)/agents/page.tsx
src/app/(dashboard)/instagram/automations/page.tsx  src/app/(dashboard)/instagram/basics/page.tsx
src/app/(dashboard)/instagram/insights/page.tsx  src/app/(dashboard)/whatsapp/automations/page.tsx
src/components/settings/** except settings/inbox* (module 2)   (consent-keywords-card, channel-shortcuts, settings-grid/row tests, billing/, numbers/, teams/ ...)
src/components/ai/agents/agent-dialog.tsx  agent-test-panel.tsx  agent-view.ts  agents-panel.tsx  src/components/ai/ai-views.test.ts
src/components/agents/khaga-icon.tsx  khaga-icon.module.css  ai-activity.test.tsx
src/lib/settings/settings-index.ts
```
**Careful:** `agent-dialog.tsx`, `agent-view.ts`, `ai-views.test.ts` were merged with main's Instagram quick replies
(PR #135). Keep **both** the one-sentence agent start and the Instagram quick replies.
The `instagram/*` and `whatsapp/automations` pages relate to module 10 tabs — check they still route correctly
with main's Automation tabs (P1 keeps main's tabs).
**Shared:** `messages/*` `Settings`, `SettingsRedesign`, `SettingsSearch`, `Agents`, `AiStudio`, `AiAssistantSettings`,
`AiQuality`, `Instagram`, `Platform` (only non-support keys).

### Module 8 — Demo data → `feat/v1-m8-demo-data`
`scripts/dev/seed-demo.ts`, `scripts/dev/demo/*.ts` (10 files). **Local development only**: must refuse to run
against production (check the existing guard), never runs in CI or deploy. Ask the user before merging this one.

---

## 5. Module 9 — Khaga Support (P2) → `feat/v1-m9-khaga-support`
Everything is in `git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2`:
- New files (take whole): `src/components/support/**`, `src/lib/support/**`, `src/app/api/support/**`,
  `src/app/api/platform/support-inbox/**`, `src/app/(platform)/platform/support-inbox/page.tsx`,
  `src/lib/platform/support-inbox.ts`, `scripts/build-help-articles.ts`, `e2e/khaga-support.spec.ts`.
- Hunks: `src/lib/rate-limit.ts` (`supportRead`, `supportWrite`, `khagaUser`, `khagaAccount`),
  `src/lib/platform/db.ts` + `src/types/platform.ts` (3 error codes), `src/app/(platform)/layout.tsx`,
  `src/app/(platform)/_components/console-shell.tsx` (Support inbox nav), `src/app/(dashboard)/dashboard-shell.tsx`
  (mount `<KhagaSupport />`), `src/app/api/cross-tenant.routes.integration.test.ts` (support rows),
  `prisma/schema.prisma` (`support_conversations`, `support_messages`), `messages/*` `KhagaSupport`,
  `Platform.supportInbox`, `Platform.nav.supportInbox`, `src/app/studio.css` launcher block,
  docs (`bodhinox-functionality.md` row, `railway.md` Khaga section).
- **Re-create the migration with a new later timestamp** (same SQL):
  `git show origin/V1_UI_Change_P2:prisma/migrations/20270117000000_khaga_support/migration.sql`
- Review it as a security-sensitive feature: FORCE RLS, definer functions for console, staff permission `support`,
  rate limits, no customer content in logs, Khaga answers only from help articles.

---

## 6. Module 10 — Automation and Flows UI (P3) → backend parts first, then `feat/v1-m10-automation-ui`
UI files (all in `git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3`):
```
src/app/(dashboard)/automation/page.tsx  + new basic/, keywords/, sequences/, rules/ pages
src/components/automation/**   src/components/automations/**  (automation-list.tsx is DELETED)
src/components/flows/**  (except phone-frame.tsx, done in module 1)
src/components/sequences/sequence-editor.tsx
src/components/layout/sections.ts  (Automation tabs: My Automations, Basic, Keywords, Sequences, Rules)
e2e/automation-list.spec.ts  e2e/flows.spec.ts  e2e/flow-versions.spec.ts
messages/*: Automations, Flows, AutomationList, AutomationBasics, AutomationKeywords, StarterFlows, AiFlowGenerator
```
### 7. Backend parts for module 10 (one branch and PR each, in this order)
| Branch | What |
|---|---|
| `feat/v1-m10-automation-backend-sequence-stats` | Sequence list API returns `open_rate` and `ctr` per sequence |
| `feat/v1-m10-automation-backend-copy-channel` | `/api/flows/[id]/duplicate` can target the other channel, keeps `extra_triggers`, refuses steps the target channel cannot run (lands as draft with issues) |
| `feat/v1-m10-automation-backend-template-trigger` | Template create (`POST /api/flows` with `template_slug`) accepts a trigger override (WhatsApp default-reply ready-made) |
| `feat/v1-m10-automation-backend-end-node` (B1) | Explicit End step; empty next step = completed |
| `feat/v1-m10-automation-backend-wa-logic` (B2, B3) | WhatsApp logic-step proof, Smart Delay warning, more WhatsApp triggers |
| `feat/v1-m10-automation-backend-data-collection` (B4) | Data Collection reply types and expiry |
| `feat/v1-m10-automation-backend-ai-step` (B5) | AI step on both channels; "Start with AI chat" builder |
| `feat/v1-m10-automation-backend-metrics` (B6) | Published-flow metrics drill-down API |

You may land `feat/v1-m10-automation-ui` after the first three parts; B1–B6 UI pieces stay hidden or read-only
until their backend merges. **Tests that the P3 UI breaks:** add-step accordion (`data-open`, `openGroup`) in
`canvas-extras.test.ts`, New Automation footer AI button (now a banner), sentence-case trigger names
("Keyword match"), flow preview shows sample values instead of raw `{{contact.name}}`, flow-list columns,
the three e2e specs.

---

## 8. Module 11 — Rules into Flows (decided direction; confirm with the user before starting)
1. `feat/v1-m11-rules-ui`: hide the Rules tab and "New rule" for workspaces with **no** rules; workspaces with rules
   see a banner "Rules are moving into Flows. Your rules keep working." (UI only).
2. `feat/v1-m11-rules-into-flows`: add flow triggers `tag_removed`, `field_changed`, `conversation_assigned`,
   date-field trigger (birthday/reminder, contact time zone, yearly repeat); event flows must run alongside an
   active chat run; do not fire from bulk actions; same flow per contact at most once per 30 s; tests.
3. Later: "Convert to flow" per rule (draft → check → publish flow and pause rule together → undo), then retire
   Rules with notice. Keep `src/lib/automations` engine and tables.

---

## 9. Progress tracker (update after every PR)

| # | Module | Backend PR | UI PR | Merged | Notes |
|---|---|---|---|---|---|
| 1 | Shell and UI kit | n/a | | | |
| 2 | Inbox | | | | pins/Away decision: |
| 3 | Contacts | | | | |
| 4 | Home | n/a | | | |
| 5 | Campaigns/Templates | | | | |
| 6 | Ads/Commerce | | | | |
| 7 | Settings/AI | | | | |
| 8 | Demo data | n/a | | | |
| 9 | Khaga Support | (same) | | | |
| 10 | Automation | parts: | | | |
| 11 | Rules into Flows | | | | |

---

## 10. Conflict and miss prevention checklist (run for every PR)

- [ ] Branch created from fresh `origin/main` after `git fetch origin`.
- [ ] Open PRs checked; no other PR touches the same files (if one does, wait or coordinate with the user).
- [ ] Only module files taken whole; shared files changed by hunks only.
- [ ] `git diff origin/main --stat` shows only this module's files (+ its locale keys/docs).
- [ ] New migration timestamp later than main's newest; schema + inventory updated.
- [ ] typecheck, lint, test:all:local, build all pass. Output pasted in the PR description.
- [ ] Feature inventory and runbook updated.
- [ ] `git merge origin/main` right before asking to merge; checks re-run.
- [ ] After merge: section 9 updated; module paths compared again with the V1 branch (2c).
- [ ] User told to ask System B to rebuild the V1 branches on the new main.

## 11. If something goes wrong
- A file differs between main and the V1 branch in ways not caused by this redesign → main is newer: keep
  main's change and re-apply only the UI hunk.
- Typecheck fails because a module needs another module's file → land the needed file in the earlier module's
  PR, or include it here and say so in the PR.
- A test in the V1 branch fails against the real backend → fix the code or test, never skip it.
- Unsure whether something is UI-only or changes behaviour → stop and ask the user.
