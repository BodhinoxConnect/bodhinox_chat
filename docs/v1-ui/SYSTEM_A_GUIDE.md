# V1 UI change — System A runbook (for Claude on System A)

You are Claude Code on **System A**. Bring the V1 redesign into `main` **phase by phase: P1, P2, P3, then P4** (P4: read `docs/v1-ui/P4-HANDOFF.md` first).
In each phase you first **read the UI**, then build **everything it needs together**: database, migrations,
backend, tests and the UI itself. A phase is finished only when all of it is merged. Then start the next phase.

Repository: `UDAY368/bodhinox_chat`. GitHub is the only shared state with System B.
Read first: `CLAUDE.md`, `AGENTS.md`, `docs/two-system-workflow.md` section 10,
and `git show origin/V1_UI_Change_P3:docs/v1-ui/HANDOFF.md`.

---

## 0. The reference branches (read-only, never merged)

| Phase | Branch | What it adds | See exactly what it adds |
|---|---|---|---|
| P1 | `origin/V1_UI_Change_P1` | Shell + UI kit, Inbox, Contacts, Home, Campaigns/Templates, Ads/Commerce, Settings/AI, demo data | `git diff origin/main origin/V1_UI_Change_P1` (while P1 is in progress) |
| P2 | `origin/V1_UI_Change_P2` | Khaga Support messenger + console Support inbox | `git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2` |
| P3 | `origin/V1_UI_Change_P3` | ManyChat-style Automation section + flow builder | `git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3` |
| P4 | `origin/V1_UI_Change_P4` | Whole-app redesign, Khaga Ads Manager, Settings, Analytics, store builder | `git diff f7902dc80 origin/V1_UI_Change_P4` |

The P2 and P3 diffs stay valid even after P1 is in main, so System B does not need to rebuild anything.

---

## 1. Golden rules

1. **Never** merge, rebase onto or cherry-pick a whole `V1_UI_Change_*` branch. Copy files and hunks only.
2. **Never** push to `main`, never force-push, never `--no-verify`.
3. Every branch starts from a **fresh** `origin/main` (`git fetch origin` first).
4. Before editing, check open PRs for overlapping files: `gh pr list --state open --json number,title,headRefName,files`.
5. Migrations: **additive only**, timestamp **later than main's newest** (`git ls-tree --name-only origin/main prisma/migrations/ | sort | tail -1`).
   Never edit a migration already in main. The V1 branches' own migrations are re-created with a new timestamp.
6. `CLAUDE.md` tenancy, security and durability rules always win: `withTenant` on every domain query, role from
   active membership + live session, CSRF/origin checks on mutations, queue before acknowledging, no customer
   content or secrets in logs, never expose tables/raw SQL/tokens to the browser.
7. Shared files are changed **by hunks only**, never copied whole: `messages/*.json`, `src/types/index.ts`,
   `prisma/schema.prisma`, `prisma/schema-inventory.json`, `src/app/studio.css`, `src/components/ui/*`,
   `src/components/layout/*`, `docs/*`. Module-only files may be taken whole and then reviewed.
8. Before every push: `npm run typecheck`, `npm run lint`, `npm run test:all:local`, `npm run build`.
9. Every PR updates `docs/architecture/bodhinox-functionality.md` (feature inventory) and
   `docs/deployment/railway.md` (runbook) when behaviour, data or deploy steps change.
10. Use the UDAY368 `gh` token. Commit messages end with the Co-Authored-By line from your system reminder.
11. **Stop and ask the user** at every STOP below, before merging any PR, deleting anything, or doing anything
    this file does not cover. Pushing a feature branch and opening a PR is allowed.

---

## 2. The phase loop (same for P1, P2 and P3)

### Step 1 — Read the UI first (no code changes)
1. Open the reference branch in a separate folder so your main checkout stays clean:
   ```powershell
   git fetch origin
   git worktree add ..\v1-read origin/V1_UI_Change_P1      # P2 / P3 for later phases
   ```
2. In `..\v1-read`: `npm ci`, then run it against the **local** Docker test database only
   (`node scripts/test-db-local.cjs`, demo data `scripts/dev/seed-demo.ts`). Never use production or `.env.local`
   with plain `npm run dev`. Open every screen of the phase (section 4/5/6 lists them) in light, dark and 320px.
3. Read the phase diff file by file (`git diff <base> <phase-branch> -- <module paths>`).
4. Write the **gap report** `docs/v1-ui/<P1|P2|P3>-GAP.md` on a branch `docs/v1-<p>-gap-report`:
   one row per visible feature:

   | Screen | Feature | UI files | Data it shows / saves | Existing API? | Missing backend | Migration? | Tests needed | Status |
   |---|---|---|---|---|---|---|---|---|

   Mark anything that works only in the browser (localStorage), shows placeholder numbers, or calls an API
   that does not exist. Every row must end up "done" or "won't do (user said)".
5. **STOP:** push the gap report branch, open a PR, show the user the table and the module order (step 2), and
   wait for approval. Ask the open decisions listed for the phase.

### Step 2 — Build module by module (backend + database + tests + UI together)
For each module of the phase, in the order of section 4/5/6, one branch and one PR:
```powershell
git fetch origin
git switch -c feat/v1-<p>-<module> origin/main
```
Inside that branch, in this order:
1. **Database:** new migration(s) with a fresh later timestamp; update `schema.prisma` and `schema-inventory.json`;
   `npx prisma generate`. FORCE RLS and `account_id` on every new table; grants for the app/worker roles only as needed.
2. **Backend:** `src/lib/...` logic and `src/app/api/...` routes. Inside `withTenant`, role checks, CSRF on mutations,
   rate limits where users can spam, queue jobs before acknowledging.
3. **Backend tests:** unit tests, `*.integration.test.ts` for database behaviour (tenancy: another account cannot read
   or write; durability: no double-send; role: a viewer cannot mutate), and add new routes to
   `src/app/api/cross-tenant.routes.integration.test.ts`.
4. **UI:** take the module files from the reference branch (`git checkout origin/V1_UI_Change_<p> -- <path>`),
   shared files by hunks (`git checkout -p ...` or by hand), the module's locale namespaces in all four
   `messages/*.json` (valid JSON, CRLF). Replace local-only or placeholder data with the real API from 2.
5. **UI tests:** fix the module's unit tests and e2e specs so they test the new UI (never delete coverage).
   `npm run test:e2e:local -- <spec>` for the module's specs.
6. **Check it running:** local dev with demo data; every gap-report row of this module works end to end;
   light, dark, 320px.
7. **Checks + docs:** rule 8 and rule 9; tick the module's rows in `docs/v1-ui/<P>-GAP.md` (in this PR).
8. Push, open PR (description: what changed, migration, tests run with output, gap rows closed),
   `git merge origin/main`, re-run checks.
9. **STOP:** ask the user to review and merge. Start the next module only after the merge.

If a module is large, split it into two PRs on the same branch name pattern
(`feat/v1-<p>-<module>-backend`, then `feat/v1-<p>-<module>-ui`): backend first, old UI must keep working.

### Step 3 — Close the phase
1. Every gap-report row is done (or user-approved "won't do").
2. Nothing of the phase is left: `git diff --stat origin/main origin/V1_UI_Change_P1 -- <phase paths>` shows only
   intended differences (main newer, or user-approved). For P2/P3 compare the phase's added paths the same way.
3. Full run: `npm run test:all:local` and `npm run test:e2e:local` on `origin/main` after the last merge.
4. Remove the read folder: `git worktree remove ..\v1-read`.
5. **STOP:** report the phase as complete (tracker, section 7) and ask the user to start the next phase.

---

## 3. Branch names at a glance

| Phase | Gap report | Module branches (in order) |
|---|---|---|
| P1 | `docs/v1-p1-gap-report` | `feat/v1-p1-shell-ui-kit`, `feat/v1-p1-inbox`, `feat/v1-p1-contacts`, `feat/v1-p1-home`, `feat/v1-p1-campaigns-templates`, `feat/v1-p1-ads-commerce`, `feat/v1-p1-settings-ai`, `feat/v1-p1-demo-data` |
| P2 | `docs/v1-p2-gap-report` | `feat/v1-p2-khaga-support` |
| P3 | `docs/v1-p3-gap-report` | `feat/v1-p3-automation-ui-shell`, `feat/v1-p3-sequence-stats`, `feat/v1-p3-copy-channel`, `feat/v1-p3-template-trigger`, `feat/v1-p3-end-node`, `feat/v1-p3-whatsapp-logic`, `feat/v1-p3-data-collection`, `feat/v1-p3-ai-step`, `feat/v1-p3-metrics`, `feat/v1-p3-rules-into-flows` |

---

## 4. Phase P1 — modules (`origin/V1_UI_Change_P1`)

### P1.1 Shell and UI kit → `feat/v1-p1-shell-ui-kit` (land first: every other module uses it)
- **Backend/DB:** none. "Away" switch is per browser (`src/lib/presence-manual.ts`) — decision in P1.2.
- **Files (whole):** `src/components/layout/{account-menu,header,page-search,section-tabs,sections,sidebar}.tsx|ts` and their
  tests; `src/components/ui/{info-hint,phone-frame,rail-tip,title-tooltips,dropdown-menu,select,page-header}.tsx`,
  `design-kit.test.tsx`; `src/components/themed-toaster.tsx`; `src/components/notifications/{notification-meta.ts,notifications-panel.tsx}`;
  `src/app/(dashboard)/notifications/page.tsx`; `src/components/presence/presence-heartbeat.tsx`; `src/lib/presence-manual.ts`;
  `src/components/interactive/{interactive-builder,interactive-preview}.tsx`; `src/components/flows/phone-frame.tsx`;
  `src/app/(auth)/login/page.tsx`; `src/app/(dashboard)/dashboard-shell.tsx` (without `<KhagaSupport />`: that is P2).
- **Hunks:** `src/app/studio.css` (scrollbars, tooltips, motion; skip any "Khaga Support launcher" block: P2 removes it);
  locales `Sidebar`, `Header`, `LoginPage`, `Notifications`, `Interactive`, `GatedButton`, `Validation`.
- **Watch:** `sections.ts` adds Contacts tabs `/contacts/lists` and `/contacts/tags` — add those two lines in P1.3, not here (no 404 tabs).
- **Tests:** `sections.test.ts`, `page-search-navigation.test.ts`, `sidebar.test.tsx`, `header.test.tsx`, `design-kit.test.tsx`.

### P1.2 Inbox → `feat/v1-p1-inbox`
- **DB + backend:**
  1. Message delivery times: re-create
     `git show origin/V1_UI_Change_P1:prisma/migrations/20270110000000_message_delivery_times/migration.sql`
     with a new timestamp (`messages.sent_at`, `delivered_at`, `read_at`, timestamptz null). Hunks of
     `schema.prisma`, `schema-inventory.json`, `src/types/index.ts`, `src/lib/whatsapp/ingest.ts` (status webhooks write
     the times, never backwards) + `ingest.integration.test.ts`. Runbook entry.
  2. **STOP — ask the user:** save **pinned chats** (now per browser, `pinned-chats.ts`) and the **Away switch** per member
     in the database? If yes: `conversation_pins` (account_id, user_id, conversation_id, pinned_at; FORCE RLS; unique;
     limit `PIN_LIMIT`) + `/api/conversations/[id]/pin`, and a member presence field + API; tenancy tests.
  3. Verify existing APIs for: label/tag create and delete from the rail (role check on delete), lead stage from the
     contact panel, assign menu, "stepped in" events. Add what is missing, with tests.
- **UI (whole):** `src/components/inbox/**` (43 files; `khaga-section.tsx` is the Khaga **AI** panel, not Support),
  `src/components/settings/inbox-settings.tsx`, `src/components/settings/inbox/{automation-pause-card,working-hours-card}.tsx`,
  `e2e/inbox-layout.spec.ts`, `e2e/inbox-premium.spec.ts`.
- **Hunks:** locales `Inbox`, `InboxSearch`, `inboxSettings`, `AiAssist`, `AiAssessment`, `AiFallback`; `studio.css` Khaga answer animation.
- **Tests:** `inbox-parity.test.ts`, `search/inbox-search.test.tsx`, `short-ago.test.ts`, the two e2e specs.

### P1.3 Contacts and Pipelines → `feat/v1-p1-contacts`
- **DB + backend:** Lists and Tags tabs need list/tag counts and bulk actions — add any missing API with tenancy tests.
- **UI (whole):** `src/app/(dashboard)/contacts/{page.tsx,lists/page.tsx,tags/page.tsx}`,
  `src/components/contacts/{contact-columns.ts,instagram-facts,lead-score-cell,lists-tab,new-list-dialog}.tsx`,
  `src/components/pipelines/deal-form.tsx`, `e2e/contacts-layout.spec.ts`.
- **Hunks:** the two Contacts tab lines in `sections.ts`; locales `Contacts`, `Pipelines`, `Sales`.

### P1.4 Home → `feat/v1-p1-home`
- **DB + backend:** verify the WhatsApp health strip, checklist and template carousel read existing data; add what is missing.
- **UI (whole):** `src/app/(dashboard)/dashboard/page.tsx`, `src/components/dashboard/**` (13 files),
  `src/components/analytics/insights/campaigns-tab.tsx`, `src/components/appointments/contact-appointments-card.tsx`.
- **Hunks:** locales `Dashboard`, `Analytics`, `Appointments`, `AiInsights`.

### P1.5 Campaigns and Templates → `feat/v1-p1-campaigns-templates`
- **DB + backend:** "write a template from the campaign wizard" must use the existing template create API (Meta
  submission rules); `src/lib/whatsapp/template-library*.ts` changes (code only) with their tests.
- **UI (whole):** `src/app/(dashboard)/broadcasts/{page,new/page,[id]/page}.tsx`, `src/components/broadcasts/**` (11),
  `src/components/templates/**` (6), `e2e/campaign-schedule.spec.ts`.
- **Hunks:** locales `Broadcasts`, `Templates`, `TemplateLibrary`, `AiCampaignAssistant`, `Marketing`.

### P1.6 Ads, Forms and Commerce → `feat/v1-p1-ads-commerce`
- **DB + backend:** ads referral count, lead forms panel, product message preview — verify data/API, add what is missing.
- **UI (whole):** `src/app/(dashboard)/{ads,forms}/page.tsx`, `src/components/ads/**` (8; `ads-not-enabled.tsx` is deleted —
  remove it and its imports), `src/components/commerce/catalog/{product-picker,send-product-dialog}.tsx`,
  `src/components/commerce/catalogue-admin/{product-form,product-message-preview}.tsx`,
  `src/components/commerce/orders/new-order-dialog.tsx`, `e2e/ads.spec.ts`.
- **Hunks:** locales `Ads`, `Commerce`.

### P1.7 Settings, AI and channel pages → `feat/v1-p1-settings-ai`
- **DB + backend:** STOP/START consent keywords card and channel shortcuts — verify existing settings APIs.
- **UI (whole):** `src/app/(dashboard)/{settings,agents}/page.tsx`, `src/app/(dashboard)/instagram/{automations,basics,insights}/page.tsx`,
  `src/app/(dashboard)/whatsapp/automations/page.tsx`, `src/components/settings/**` except `settings/inbox*` (P1.2),
  `src/components/ai/agents/{agent-dialog,agent-test-panel,agents-panel}.tsx`, `agent-view.ts`, `src/components/ai/ai-views.test.ts`,
  `src/components/agents/{khaga-icon.tsx,khaga-icon.module.css,ai-activity.test.tsx}`, `src/lib/settings/settings-index.ts`.
- **Watch:** agent files already contain main's Instagram quick replies (PR #135) **and** the one-sentence start: keep both.
- **Hunks:** locales `Settings`, `SettingsRedesign`, `SettingsSearch`, `Agents`, `AiStudio`, `AiAssistantSettings`, `AiQuality`, `Instagram`.

### P1.8 Demo data → `feat/v1-p1-demo-data`
- `scripts/dev/seed-demo.ts`, `scripts/dev/demo/*.ts` (10). Local development only: must refuse production, never run
  in CI/deploy. **STOP:** ask the user before merging.

---

## 5. Phase P2 — Khaga Support (`git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2`)

One module → `feat/v1-p2-khaga-support` (split backend/UI PRs if review is too big).
- **DB:** re-create `git show origin/V1_UI_Change_P2:prisma/migrations/20270117000000_khaga_support/migration.sql` with a new
  timestamp (`support_conversations`, `support_messages`, FORCE RLS, console definer functions); `schema.prisma` hunks.
- **Backend:** `src/lib/support/**`, `src/app/api/support/**`, `src/app/api/platform/support-inbox/**`, `src/lib/platform/support-inbox.ts`;
  hunks in `src/lib/rate-limit.ts` (`supportRead`, `supportWrite`, `khagaUser`, `khagaAccount`), `src/lib/platform/db.ts`,
  `src/types/platform.ts`; `scripts/build-help-articles.ts`.
- **Tests:** the `src/lib/support/*.test.ts` files, support rows in `cross-tenant.routes.integration.test.ts`, `e2e/khaga-support.spec.ts`.
- **UI:** `src/components/support/**`, `src/app/(platform)/platform/support-inbox/page.tsx`, hunks in
  `src/app/(platform)/layout.tsx`, `_components/console-shell.tsx`, `src/app/(dashboard)/dashboard-shell.tsx` (`<KhagaSupport />`),
  locales `KhagaSupport`, `Platform.supportInbox`, `Platform.nav.supportInbox`.
- **How members open it (final UI, updated after the first P2 push):** **Support** is a sidebar row just below Settings
  (`SupportLauncher` in `src/components/support/support-button.tsx`, an `<li>` in the Settings `<ul>` in `sidebar.tsx`): a small
  Khaga icon and the label like the other rows, highlighted while the panel is open; the icon with a tooltip in the collapsed
  rail; the same row in the phone drawer (the drawer closes and the panel opens full screen). The panel opens beside the
  sidebar, level with the row (measured from the row and the sidebar's right edge), 360 wide; Home is only as tall as its
  content and does not scroll (compact header row, latest conversation, Ask + Annotate in one card, Search); other views are
  at most 520 px. Red badge = unseen replies, blue = unsent page notes. Open/unread/notes/annotating state is shared through
  `src/components/support/support-store.ts` (`useSyncExternalStore`). There is no floating launcher: the old 3D sun
  (`khaga-sun-3d.tsx`) and its `studio.css` keyframes are gone, do not port them. Test ids: `khaga-launcher` (the Support
  row), `khaga-unread`, `khaga-panel`. Locale keys: `KhagaSupport.button` added; `askKhaga`, `menuItem` removed.
  UI only: no backend change.
- **Changed again in P3 (2026-12-07):** members asked for the flying 3D Khaga back. Port the P2 UI as described above
  first. Then bring in the launcher follow-up from P3 as a small UI-only PR `feat/v1-p2-khaga-orb`; ask the user
  whether it lands after the P2 PR or with it. Its files are `khaga-sun-3d.tsx`, `khaga-flight.ts`,
  `khaga-reactions.ts` and the `khaga-support.tsx` changes, plus the `khaga-*` rules in `studio.css` and
  `KhagaSupport.mood.*`. Details: the HANDOFF "P3 update" table.
- **Docs:** feature inventory row and the Khaga Support runbook section (both in the P2 branch's docs).
- **Security review:** staff `support` permission, rate limits, no customer content in logs, Khaga answers only from help articles.

---

## 6. Phase P3 — Automation (`git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3`)

UI files: `src/app/(dashboard)/automation/**` (+ new `basic`, `keywords`, `sequences`, `rules` pages),
`src/components/automation/**`, `src/components/automations/**` (`automation-list.tsx` deleted), `src/components/flows/**`,
`src/components/sequences/sequence-editor.tsx`, Automation tabs in `sections.ts`, e2e `automation-list`, `flows`, `flow-versions`;
locales `Automations`, `Flows`, `AutomationList`, `AutomationBasics`, `AutomationKeywords`, `StarterFlows`, `AiFlowGenerator`.

**Second P3 snapshot (2026-12-07).** `git diff b70ab511 origin/V1_UI_Change_P3` shows only the update. It adds:
- The Instagram Guided setup side sheet: `src/components/instagram/guided-setup-sheet.tsx` and `src/lib/instagram/wizard-form.ts`. The Quick automations page is gone.
- The rule builder's new pickers, and the Build a flow with Khaga redesign.
- The Date answer UI and the flow canvas, Preview and Dry run work.
- Shared UI kit pieces: `ui/choice-list.tsx`, `ui/phone-frame.tsx` and `layout/header-slot.tsx`. Port these with row 1 if P1.1 has not taken them yet.
- The Khaga launcher follow-up described in §5.

The full table is in HANDOFF under "P3 update". Rows 11 to 13 below are new.

| Order | Branch | DB / backend / tests | UI part |
|---|---|---|---|
| 1 | `feat/v1-p3-automation-ui-shell` | none | Tabs, list, canvas cards, step picker, rules two columns, AI banner, preview samples. Features without backend yet stay hidden. Fix: `canvas-extras.test.ts` (no accordion), New Automation banner, sentence-case trigger names, preview sample values, flow-list columns, 3 e2e specs |
| 2 | `feat/v1-p3-sequence-stats` | Sequence list API returns `open_rate`, `ctr` | Sequence columns |
| 3 | `feat/v1-p3-copy-channel` | Duplicate route targets the other channel, keeps `extra_triggers`, unsupported steps → draft with issues | "Copy to Instagram/WhatsApp" |
| 4 | `feat/v1-p3-template-trigger` | Template create accepts a trigger override | WhatsApp default-reply ready-made |
| 5 | `feat/v1-p3-end-node` (B1) | End step; empty next step = completed | End in the step picker |
| 6 | `feat/v1-p3-whatsapp-logic` (B2, B3) | WhatsApp logic-step proof, Smart Delay warning, more WhatsApp triggers | Those steps/triggers on WhatsApp |
| 7 | `feat/v1-p3-data-collection` (B4) | Reply types and expiry | Data Collection editor |
| 8 | `feat/v1-p3-ai-step` (B5) | AI step on both channels, "Start with AI chat" | AI step + chat builder |
| 9 | `feat/v1-p3-metrics` (B6) | Metrics drill-down API | Published-flow metrics |
| 10 | `feat/v1-p3-rules-into-flows` | **STOP — confirm with the user first.** Flow triggers `tag_removed`, `field_changed`, `conversation_assigned`, date-field (birthday/reminder, time zone, yearly); event flows run alongside an active chat run; not from bulk actions; once per 30 s per contact | Hide Rules for workspaces with none; banner "Rules are moving into Flows" for the rest. Later (separate, ask): Convert-to-flow, then retire Rules |
| 11 | `feat/v1-p3-date-answer` | Date answer: the step-config fields, validation, engine (time zone, closed days), WhatsApp calendar. See `DATE_ANSWER_SYSTEM_A_HANDOVER.md` | Ask question › Answer: Date (built) |
| 12 | `feat/v1-p3-ai-instagram` | `POST /api/ai/generate-flow` takes a channel and drafts Instagram flows. See `KHAGA_AI_INSTAGRAM_HANDOVER.md` | Khaga card on Instagram's start screen |
| 13 | `feat/v1-p3-guided-setup-follow-up` | Already built with tests on P3: `ask_follow_up`, `follow_up_text`, `follow_up_hours` on `POST /api/instagram/wizards` (`src/lib/instagram/wizards.ts`, `wizard-form.ts`, their tests). Run the tests and review the reminder graph (tracked card, `smart_delay`, `link_click`, `send_message`) | Timeline form and the follow-up step in the Guided setup sheet |

---

## 7. Progress tracker (show after every PR)

| Phase | Module | Branch | PR | Migration | Tests | Merged |
|---|---|---|---|---|---|---|
| P1 | Gap report | docs/v1-p1-gap-report | | – | – | |
| P1 | Shell and UI kit | feat/v1-p1-shell-ui-kit | | – | | |
| P1 | Inbox | feat/v1-p1-inbox | | delivery times (+ pins?) | | |
| P1 | Contacts | feat/v1-p1-contacts | | | | |
| P1 | Home | feat/v1-p1-home | | | | |
| P1 | Campaigns/Templates | feat/v1-p1-campaigns-templates | | | | |
| P1 | Ads/Commerce | feat/v1-p1-ads-commerce | | | | |
| P1 | Settings/AI | feat/v1-p1-settings-ai | | | | |
| P1 | Demo data | feat/v1-p1-demo-data | | – | | |
| P2 | Gap report | docs/v1-p2-gap-report | | – | – | |
| P2 | Khaga Support | feat/v1-p2-khaga-support | | khaga_support | | |
| P3 | Gap report | docs/v1-p3-gap-report | | – | – | |
| P3 | (rows 1–13 of section 6) | | | | | |
| P2 | Khaga orb follow-up (from P3) | feat/v1-p2-khaga-orb | | – | | |

## 8. Checklist for every PR
- [ ] Fresh `origin/main` branch; open PRs checked for overlapping files.
- [ ] Gap-report rows for this module all done.
- [ ] Migration additive, later timestamp, schema + inventory updated, runbook entry.
- [ ] Tenancy, role, durability tests added for new data and routes.
- [ ] Module files whole, shared files by hunks; `git diff origin/main --stat` shows only this module.
- [ ] typecheck, lint, test:all:local, build pass (output in the PR); module e2e specs pass.
- [ ] Checked running locally (light, dark, 320px) with demo data.
- [ ] Feature inventory updated; `git merge origin/main` right before asking to merge.

## 9. If something goes wrong
- Main changed a file the V1 branch also changed → keep main's change, re-apply only the UI hunk.
- A module needs a file from a later module → move that file into the current PR and say so.
- A V1 UI piece needs backend that the user has not approved → keep it hidden, note it in the gap report, ask.
- Unsure whether something changes behaviour, data or security → stop and ask the user.
