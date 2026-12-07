# V1 UI change — P3 gap report (Automation), refreshed against P3 head 2811375b

Reference branch: `origin/V1_UI_Change_P3` at **2811375b** (read-only, never merged, rebased or cherry-picked).
P3 now has three snapshot commits on top of P2:

| Commit | What |
|---|---|
| 20f77b25 | First snapshot: ManyChat-style Automation section and flow builder |
| b283747e | Second snapshot: inbox-style lists, New automation start screen, Guided setup side sheet, rule builder pickers, Build a flow with Khaga, Date answer UI, canvas / Preview / Dry run, shared UI kit pieces, the flying 3D Khaga launcher |
| 2811375b | Third snapshot: Guided setup follow-up reminder (backend + tests) and the timeline form |

`git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3` (all of P3): **132 files, +10,952 / −3,740**.
`git diff b70ab511 origin/V1_UI_Change_P3` (the 2026-12-07 updates): **107 files, +8,051 / −2,986**.

How this was checked (2026-12-07, System A, `docs/v1-p3-gap-report` merged with origin/main d7fec533, after #150–#157):
- For each of the 132 files, main's blob was compared with P2's and P3's: **69 files: main = P2 base** (P3 hunks
  apply as they are), **33 files: main has moved on** since P2 (see "Main moved on"), **30 files: new in P3**.
- Every `/api/...` URL in P3's source files was listed (46 distinct routes) and looked up on main: **all 46 exist**.
  Two exist but refuse or ignore what P3 now sends: the wizards follow-up fields (row 13) and the generator channel (row 12).
- Locale keys compared main vs P3 by flattened key, namespace by namespace (`messages/en.json`; the four files share keys).
- Backend facts for each row were read on main (`src/lib/sequences/store.ts`, `src/app/api/flows/**`,
  `src/lib/flows/{engine,types,validate,input-formats}.ts`, `src/lib/channels/capabilities.ts`,
  `src/lib/instagram/wizards.ts`, `src/lib/ai/flow-generator.ts`, `prisma/schema.prisma`).
- `graphify query` was run first, on the main checkout's `graphify-out/graph.json` (the gap worktree has no graph.json).
- Not run: no `npm ci`, build, tests, database or browser. "Breaks" below means found by reading.

## Owner decisions (2026-12-07)

1. **Build rows 1–9 and 11–13 tonight; merge each PR when CI is green.**
2. **Row 10 (Rules into Flows) is skipped for now.** Nothing of it is built, branched or migrated.
3. **The Khaga orb launcher (`feat/v1-p2-khaga-orb`) lands tonight, design only.** The existing `khaga-support.tsx`
   support logic (tickets, page notes, support link, drafts, CSAT, unread) must not change.
4. **Khaga Support stays on 2 allowlisted workspaces** (`KHAGA_SUPPORT_ACCOUNTS`); no wider rollout.

## Headline

1. **Every P3 screen reads and writes through routes main already has.** No row needs a new table for its UI to land.
   Rows that may need a migration: **11** (calendar form per WhatsApp number: likely one additive column), and only
   possibly **6** (if "more WhatsApp triggers" means new trigger types) and **9** (if the drill-down query needs an
   index). Rows 1–5, 7, 8, 12, 13: no migration.
2. **Row 13 must land before (or with) the Guided setup sheet.** The sheet always sends `ask_follow_up` for comment
   links; main's `POST /api/instagram/wizards` body is strict (unknown fields refused), so on main every comment-links
   guided setup would fail with 400 until `wizards.ts` gains the three fields.
3. **Page-note markers (#155) are the new cross-cutting rule.** Main added `data-support-area` markers to 25 of the
   files P3 changes, and `src/lib/support/areas.test.ts` fails when a registry entry is unused or lists a missing file.
   P3's files predate #155 and carry no markers. Every P3 port re-adds the markers, adds ones for the new screens
   (tabs, Basic, Keywords, Guided setup sheet) and updates `src/lib/support/areas.ts` in the same PR.
4. **Rows 2 and 5 are done on main** (sequence `open_rate`/`ctr`; End step and its "completed" outcome). Row 2 needs
   only a test; row 5 a tests-only check of every step type.
5. **Rows 4, 7, 8, 9 still have no P3 UI.** Building them tonight means a minimal System A UI, or backend only with the
   UI hidden (guide §9). Recommendations per row below; questions Q1–Q3.
6. **Row 1 is ~7,000 changed lines.** Split it into 1a (section and lists) and 1b (flow editor).
7. **Shared UI kit:** `ui/phone-frame.tsx` and `layout/header-slot.tsx` are on main (equal to the P2 base) and P3
   changes them; `ui/choice-list.tsx` is not on main. All three ride with row 1 (P1.1 is closed).

## Main moved on since P2 (33 files differ)

| Main change | Files | What to do |
|---|---|---|
| #155 annotation location: `data-support-area` markers | 25 automation / flows / runs / Instagram / ads files | Take P3's file, re-add every marker main has (same ids), add ids for new screens, update `areas.ts` |
| #151/#152/#155/#157 Khaga Support UI | `support/khaga-support.tsx` (+465/−162 vs P2), `support/support-button.tsx` | Orb PR only: apply P3's orb hunks by hand onto main's file; never take P3's file whole |
| P1 #145 ads / commerce | `ads/create-ad-dialog.tsx`, `ads/audiences-panel.tsx`, `e2e/ads.spec.ts` | Hunks: keep main's "Ads" heading and trigger name; take P3's ChoiceList lines in 1a and the editor-menu lines of `ads.spec.ts` in 1b |
| P1 #143/#137/#146 | `inbox/template-picker.tsx`, `layout/header.tsx`, `layout/page-search-navigation.test.ts` | Hunks |
| P1/P2 locales, feature inventory | `messages/*.json`, `docs/architecture/bodhinox-functionality.md` | Hunks by namespace (below) |

The other P3 files are at the P2 base on main and can be taken whole (then reviewed): the rest of
`src/components/flows/**` and `src/components/automation/**`, `src/lib/instagram/{wizards,wizard-form}.ts` and their
tests, `src/lib/flows/templates.ts`, `src/app/studio.css`, `ui/{phone-frame,select,option-select,switch,gated-button}.tsx`,
`layout/{header-slot,sections,page-search,page-search-navigation}.ts(x)`. Shared files (`studio.css`, `ui/*`,
`layout/*`, `messages/*`, docs) still go in by hunk per guide rule 7.

## P3 screens and what they call

| Screen | UI files (P3) | Routes called (all on main) | Backend gap |
|---|---|---|---|
| Automation tabs: My Automations / Basic / Keywords / Sequences / Rules | `layout/sections.ts`, `layout/header-slot.tsx` (header actions slot), `automation/page.tsx` + new `basic`, `keywords`, `sequences`, `rules` pages | – | none |
| My Automations / Sequences / Rules lists (list/grid switch, folders rail, Trash in rail, sentence rows, status pill, Live switch, row ⋮) | `flows/flow-list.tsx`, `automation/{automation-items.ts,trigger-sentence.tsx,rename-dialog.tsx}` | `GET/POST /api/flows`, `GET /api/automations`, `GET /api/sequences`, `/api/flows/folders[/id]`, `/api/flows/[id]/folder`, `/api/flows/[id]/activate`, `/api/flows/[id]/duplicate`, `/api/automations/[id]` | none (Copy to other channel widening: row 3) |
| New automation window (start screen, Popular row, gallery, details, scratch, blank rule / sequence) | `automation/new-automation-dialog.tsx`, `flows/template-gallery.tsx` | `GET /api/flows/templates`, `POST /api/flows {template_slug, channel_scope}` | none |
| Build a flow with Khaga (inline AI view, idea chips) | `new-automation-dialog.tsx`, `flows/ai-generate-dialog.tsx` | `POST /api/ai/generate-flow {goal}` | Instagram: row 12 (card stays WhatsApp-only until then) |
| Basic (cards per channel) | `automation/{automation-basics.tsx,basics.ts}` | `GET /api/flows?channel=whatsapp`, `GET /api/automations`, `GET /api/whatsapp/ice-breakers`, `GET /api/instagram/home`, `POST /api/flows` | none |
| Keywords (+ Clashes rail, New keyword) | `automation/{keyword-list.tsx,keyword-rows.ts}` | `GET /api/flows`, `GET /api/automations`, `POST /api/flows` | none (clash is advisory) |
| Instagram Guided setup side sheet (`/automation?wizard=…`, `?edit=<flow id>`, Save as new) | `instagram/guided-setup-sheet.tsx`, `lib/instagram/wizard-form.ts`, `instagram/android-phone.tsx`, `ui/choice-list.tsx`; `instagram/quick-automations/page.tsx` becomes a redirect | `POST /api/instagram/wizards`, `GET /api/flows/[id]` | **row 13 backend first** (strict body) |
| Rule builder (grouped trigger picker; + opens step picker tiles) | `automations/{automation-builder,edit-automation,rule-phone-preview,automation-logs}.tsx` | `/api/automations/[id]`, `/api/account/members`, `/api/segments`, `/api/workspace-attributes` | none |
| Sequence editor (timeline table) | `sequences/{sequence-editor,whatsapp-step}.tsx` | `/api/sequences/**` | none (row 2 done) |
| Flow editor: left-to-right canvas, toolbar, cards, ports, Simple builder, header in the app bar, ⋮ menu, Versions / Revert, Testing pill, Set live walk-through | `flows/{flow-canvas,canvas-extras,canvas-layout,flow-builder,flow-editor-*,header,version-bar,go-live,flow-settings,validation-panel,shared}`, `flows/triggers/*` | `GET/PUT /api/flows/[id]`, `/api/flows/[id]/versions[/id]`, `/activate`, `/number`, `/api/flows/test-request`, `/api/quick-replies/options`, `/api/whatsapp/forms`, `/api/account/conversion-events` | WhatsApp logic steps: row 6 |
| Preview and Dry run inside the phone | `flows/{flow-preview,dry-run-panel,phone-frame,preview-context}`, `ui/phone-frame.tsx` | `POST /api/flows/[id]/dry-run` | none |
| Step panels, Date answer settings | `flows/forms/*`, `forms/date-answer-settings.tsx`, `flows/date-answer.ts` | – | Date answer engine: row 11 |
| Runs pages (plain words) | `app/(dashboard)/flows/[id]/runs/**` | `/api/flows/[id]/runs[/id][/replay]`, `/runs/cancel` | none |
| Khaga orb launcher | `support/{khaga-sun-3d,khaga-flight,khaga-reactions}`, hunks in `khaga-support.tsx`, `support-button.tsx`, `studio.css` `khaga-*` | – | none |
| UI kit in P1 areas | `ui/{choice-list,select,option-select,switch,gated-button}.tsx`; `ads/{audiences-panel,create-ad-dialog}`, `commerce/store-site/shop-access-card`, `channels/channel-gate`, `inbox/{send-form-dialog,template-picker}`, `interactive/interactive-builder` | `/api/meta-ads/*`, `/api/commerce/shop-access`, `/api/whatsapp/send` (calls unchanged) | none |

Security (CLAUDE.md): every mutation above goes through `src/proxy.ts` `assertMutation` (Origin + CSRF) and the
route's own role check (`requireRole('agent')` for flow create, duplicate and generate; wizards: live session,
`assertMutation`, agent+, rate limit). Reads are member-scoped with RLS / `withTenant`. P3 adds server code only in
rows 11–13 and exposes no table, raw SQL, token or worker flag.

## Locales (main vs P3, `messages/en.json`; the same in es/pt/ko)

| Namespace | Keys P3 adds | Values P3 changes | Keys only main has | Note |
|---|---|---|---|---|
| `Sidebar` | 3 | – | – | tab labels |
| `AutomationList` | 78 | 3 | 11 | main-only keys belong to the old dialog: remove with it |
| `AutomationBasics` / `AutomationKeywords` | 23 / 43 | – | – | new |
| `Automations` | 24 | 34 | 4 (`hub.*`) | `hub.*` goes with `AutomationHubRail` |
| `Flows` | 130 | 88 | – | 1b |
| `Validation` | – | 46 | – | `Validation.flows.*` wording (S4); API validation text changes too; `unknownNodeType` still names the step type for the generator's retry prompt |
| `StarterFlows` | 10 (`dateChoice.*`, `instagram5.*guided*`) | 20 | – | keep main's `journey_router.*` |
| `AiFlowGenerator` | 9 (`ideasLabel`, `ideas.*`) | – | – | |
| `Instagram.quickAutomations` | 16 (`followUp*`, `afterLink`, `saveAsNew`, `story*`, `defaults.commentLinks.followUp`) | – | – | `defaults.commentLinks.followUp` is the server default for row 13 |
| `ChannelGate`, `PhoneFrame`, `GatedButton` | 4, 3, 1 | – | – | UI kit |
| `KhagaSupport` | 7 (`mood.*`) | 11 | 73 | **orb PR adds `mood.*` only; main's 11 values are newer: keep them** |

## Tests that will break when the P3 UI lands

Edited on P3 (port with their files): `automation-items.test.ts`, `basics.test.ts`, `trigger-sentence.test.tsx`,
`template-gallery.test.tsx`, `canvas-extras.test.ts`, `flow-settings.test.tsx`, `go-live.test.ts`,
`trigger-fields.test.ts`, `trigger-stack.test.ts`, `version-bar.test.tsx`, `phone-preview.test.tsx`,
`page-search-navigation.test.ts` (hunk: main changed it in #146), `src/lib/flows/validate.test.ts`,
`src/lib/instagram/{wizards,wizard-form}.test.ts`; e2e `automation-list`, `flows`, `flow-versions`,
`flow-basic-builder`, `flow-builder-canvas`, `flow-message-composer`, `ads` (hunk).

Not fixed on P3, will fail on main:
- `src/components/layout/sections.test.ts` (L35, L125–128 expect `instagramTools` and one tab): rewrite for five
  tabs and the new `activeTab` mapping (`/instagram/basics` → Basic, `/whatsapp/sequences/x` → Sequences,
  `/whatsapp/automations/x` → Rules, `/instagram/home` → My Automations).
- `src/lib/support/areas.test.ts` (#155): unused registry ids (`automation.hub-nav` when the rail goes,
  `instagram.quick-automations.*` when the page becomes a redirect) and `files` entries that must still exist.
- `src/components/layout/header.test.tsx`: the header gains the actions slot and the editor slot (`[data-header-editor]`).
- `src/lib/flows/templates.test.ts`: booking templates use `askDay` (new `StarterFlows.dateChoice.*` keys in all four
  locales; new nodes `type_date`, `date_today`, …) and the comment-links `followUp` default copy.
- `src/lib/support/help.test.ts`: when `docs/user-guide.md` §7 ("All / Flows / Rules / Sequences") is updated, which
  it should be; regenerate `help-articles.json` with `npx tsx scripts/build-help-articles.ts`.
- `src/components/flows/stage5-components.test.tsx`: checks the inline note P3 moves (AUTOMATION_UI_PLAN S7).
- Orb PR: `sidebar.test.tsx` L194, `khaga-support-ui.test.tsx` L39, `e2e/khaga-support.spec.ts` (the launcher row
  stays `khaga-launcher`; the robot is `khaga-robot`; "no floating launcher" expectations go).
- Any test matching uppercase builder labels (`soft-fields`, plain case now) or a raw value in a closed select:
  `ui/select.tsx` now renders each item's label app-wide, so run every component test, not only Automation's.
- Wording tests may assert: "Stopped" → "Paused", "Archive" → "Move to Trash", "Execution logs" → "Runs",
  If/else "true/false" → "Yes/No", "Set as entry" → "Make this the first step", "Publish" → "Set live".

## Build plan, SYSTEM_A_GUIDE §6 rows 1–13

Every PR: fresh `origin/main` branch, open-PR file check, P3 files whole where main = P2 base, shared files by hunk,
`data-support-area` markers + `areas.ts`, four locales, feature inventory row, `npm run typecheck`, `lint`,
`test:all:local`, `build`, the module's e2e specs, `graphify update .`, `git merge origin/main` before merging.

### Row 1 — `feat/v1-p3-automation-ui-shell` (split 1a / 1b)

**1a `feat/v1-p3-automation-ui-shell`: section, lists, Basic, Keywords, New automation, Guided setup, rule and sequence editors (~3,500 lines)**
- Whole: new `automation/{basic,keywords,sequences,rules}/page.tsx`, `automation/{automation-basics,basics,basics.test,keyword-list,keyword-rows,trigger-sentence,trigger-sentence.test}`,
  `instagram/guided-setup-sheet.tsx`, `ui/choice-list.tsx`, `lib/instagram/wizard-form.ts` (+test), `flows/template-gallery.tsx` (+test),
  `automation/{automation-items (+test),rename-dialog}`, `sequences/{sequence-editor,whatsapp-step}`,
  `automations/{automation-builder,edit-automation,rule-phone-preview,automation-logs}`, `flows/flow-list.tsx`, `flows/ai-generate-dialog.tsx`.
- Hunks: `automation/page.tsx`, `new-automation-dialog.tsx`, `layout/{sections,header,header-slot,page-search,page-search-navigation (+test)}`,
  `ui/{select,option-select,switch,gated-button,phone-frame}`, `instagram/{home,quick-automations}/page.tsx` (redirect),
  `lib/channels/routes.ts` (`guidedSetupPath`), `lib/instagram/home-summary.ts`, the ads / commerce / channel-gate /
  inbox / interactive UI-kit hunks, locales.
- Delete `automations/automation-list.tsx` (no importer). P1 holds in the same PR: `instagram/basics/page.tsx` →
  redirect to `/automation/basic?channel=instagram` (required: `AutomationHubRail` goes); Analytics campaigns link →
  `/automation/sequences`; Home "See all" → `?new=1` and `home-checklist.test.tsx`.
- Backend: none. Depends on **row 13 backend** being merged first (or folded in).
- Tests: rewrite `sections.test.ts`; new `keyword-rows.test.ts` (clash, exclude, regex/intent skipped, `any` channel);
  a viewer sees no Live switch or Set up on Basic; `areas.test.ts`; `header.test.tsx`; row 2's sequence-stats
  assertion; e2e `automation-list` plus a five-tab smoke (light, dark, 320 px).
- Risks: marker loss (#155); the strict wizard body (row 13); `ui/select.tsx` changes every select; Basic "Set up"
  drafts still need the publish validator to go live; keyword clash is advisory (wording must not promise more);
  Instagram sequences stay hidden unless enabled (`visibleChannels()`).

**1b `feat/v1-p3-flow-editor`: canvas, step picker, triggers, header and version bar, Preview, Dry run, step panels, runs pages (~4,500 lines)**
- Whole: `flows/{canvas-extras (+test),canvas-layout,flow-builder,flow-canvas,flow-editor-page,flow-editor-shell,flow-editor-state,flow-preview,dry-run-panel,flow-settings (+test),go-live (+test),header,phone-frame,phone-preview.test,preview-context,shared,trigger-fields (+test),validation-panel,version-bar (+test)}`,
  `flows/triggers/*`, `flows/forms/*` **except** `date-answer-settings.tsx` and the Date hunk of `question-forms.tsx` (row 11);
  runs pages (hunks, markers); `studio.css` non-`khaga-*` rules; e2e `flows`, `flow-versions`, `flow-basic-builder`,
  `flow-builder-canvas`, `flow-message-composer`, `ads` (hunk).
- Keep main's `nodeTypesForScope` (Stage 5 steps Instagram-only) until row 6.
- Backend: none. The `validate.ts` message wording (S4) moves with the locale hunks; `validate.test.ts` from P3.
- Risks: the largest diff; the builder bar portals into the app header from 1024 px; "Set live" wording in e2e; the
  Date answer UI stays out until row 11.

### Row 2 — `feat/v1-p3-sequence-stats`
- Size: tests only (~30 lines). Backend: none; `listSequences` / `getSequence` already return `open_rate` and `ctr`
  (`src/lib/sequences/store.ts` L86, L236–238). Fold the test into 1a: both fields asserted in
  `sequences.integration.test.ts`, and null when nothing was sent. Risk: none.

### Row 3 — `feat/v1-p3-copy-channel`
- Size: ~250 lines. Backend (`src/app/api/flows/[id]/duplicate/route.ts`): copy `extra_triggers` (dropped today), map
  each trigger to the target channel (`flowTriggersFor`) and flag ones it lacks, unsupported steps leave the copy a draft
  with validator issues, flow + nodes inserted in one `withTenant` transaction (today two statements with a
  compensating delete). UI: widen `canConvert` in `flow-list.tsx`.
- Tests: route tests with extra triggers, a cross-channel copy and a node-insert failure (no orphan flow); another
  workspace's flow stays 404; a non-admin copying a secret `api_request` stays 403. No migration (`extra_triggers` exists).
- Risk: silent trigger loss if the mapping is wrong; the copy stays a draft with `test_numbers: []`.

### Row 4 — `feat/v1-p3-template-trigger`
- Size: ~120 lines. Backend: `POST /api/flows {template_slug, trigger_type?, trigger_config?}` overrides the template's
  trigger after `flowTriggersFor(scope)` and the same trigger-config checks as the plain path. P3 has no UI for it
  (Basic creates a scratch `default_reply` draft instead). Recommended: backend plus a "WhatsApp default reply"
  ready-made in the gallery (Q2).
- Tests: override accepted; a trigger the channel lacks → 400; viewer → 403. No migration. Risk: low.

### Row 5 — `feat/v1-p3-end-node`
- Size: tests only. Main: End in the add-step list (`flow-editor-state.tsx` L417); the engine ends with
  `endRun(..., "completed", "end_node")`. One path still fails a run: a null `next_node_key` mid-advance ends
  `failed / missing_next_node` (`engine.ts` L66–70). Check which step types can reach it with an empty next; fix only
  if a flow that passed the publish validator can.
- Tests: per step type, an empty next → completed, or refused at publish. Risk: changing outcomes of live flows.

### Row 6 — `feat/v1-p3-whatsapp-logic`
- Size: ~300 lines. UI: P3's one-line `nodeTypesForScope` change (Stage 5 steps on WhatsApp too) and the
  `canvas-extras.test.ts` expectation. Backend: `capabilities.ts` already says `yes` for Actions / Randomizer /
  Smart delay / Sheets on WhatsApp (L68–71); `stage5-engine.integration.test.ts` exists. Add a WhatsApp run per step;
  Smart delay past 24 h warns "needs a template" (validator warning, not an error).
- "More WhatsApp triggers": WhatsApp already has every flow trigger except Instagram's own (`FLOW_TRIGGER_CHANNELS`).
  A new trigger type needs a `flows_trigger_type_check` widening (two migrations, NOT VALID then VALIDATE). Q3.
- Risks: sends outside the 24 h window after a Smart delay; Sheets credentials per account (`withTenant`).

### Row 7 — `feat/v1-p3-data-collection`
- Size: M. Main has: `collect_input` formats (`any|email|phone|regex|number|date|boolean`), `save_to` contact / custom
  field, `on_success_actions`, retries (`max_attempts`, `exhausted_next`), `nodeTimeout`. Missing (HANDOFF B4): more
  reply types and answer expiry. No P3 UI.
- Recommended: expiry as step config (`expire_after_hours`, JSON, no migration) + validator + engine, and a small field
  in P3's question panel (Q1).
- Tests: expiry ends the wait and follows `exhausted_next`; steps saved before are unchanged. Risk: waits of running flows.

### Row 8 — `feat/v1-p3-ai-step`
- Size: M–L. Main: `ai_reply` is `yes` on both channels (`capabilities.ts` L55, L102). Missing: goal / tasks /
  extraction into fields ("AI step") and "Start with AI chat". P3 only restyles the AI goals editor.
- Recommended: extraction into contact fields reusing `save_to` (JSON config, no migration), AI credits as today, no
  prompt or answer in logs; "Start with AI chat" = row 12's generator with a follow-up turn, stateless (Q1).
- Risks: AI credit spend; personal data from model output written to fields (validate types); logging.

### Row 9 — `feat/v1-p3-metrics`
- Size: M. Main: `GET /api/flows/[id]/node-stats` (viewer, `withTenant`, counts only: waiting / passed per step).
  Missing: the drill-down (runs that stopped at a step, by reason, over a date range). No P3 UI.
- Backend: add `stopped` per step and a range to node-stats, or `GET /api/flows/[id]/node-stats/[nodeKey]` with counts
  and run ids (no contact data); add it to `cross-tenant.routes.integration.test.ts`. An index on `flow_runs` only if
  the query plan shows a scan (`CREATE INDEX CONCURRENTLY`, its own migration).
- Risks: slow queries on a hot table; contact data leaking into metrics.

### Row 10 — `feat/v1-p3-rules-into-flows` — SKIPPED (owner, 2026-12-07)
Not built, branched or migrated. The earlier design (flag `AUTOMATION_RULES_INTO_FLOWS_ENABLED`, `flow_runs.run_kind`,
widened trigger check, date-field dedupe table, bulk-action exclusion, 30 s throttle) is in this file's first version
on PR #153 for when the owner asks again. P3's Rules tab ships as P3 shows it.

### Row 11 — `feat/v1-p3-date-answer` (`DATE_ANSWER_SYSTEM_A_HANDOVER.md` on P3)
- Size: L (~1,200 lines). UI from P3: `forms/date-answer-settings.tsx`, `flows/date-answer.ts`, the Date hunk of
  `question-forms.tsx`, the `shared.tsx` summary, `flow-preview.tsx` chips.
- Backend: pure `src/lib/flows/date-answer.ts` (business time zone from InboxSettings `timezone`; en/es/pt/ko parsing
  that still accepts `parseDateInput`'s formats; window, max days and closed days from `working_hours`; `date_text`);
  `CollectInputNodeConfig` fields `date_quick`, `date_calendar`, `date_window`, `date_max_days`, `date_skip_closed` in
  `types.ts` and `validate.ts` (near L1008: unknown `date_quick` and out-of-range max refused; calendar not Ready = a
  warning); engine taps (WhatsApp up to 3 reply buttons, Instagram quick replies), `vars[key]` stays YYYY-MM-DD plus
  `vars[key + "_text"]`, re-ask with `max_attempts`; calendar form: create and publish a one-question form
  (`flow-json.ts` already maps DatePicker), status `none|pending|ready|rejected`, `GET` + idempotent `POST`
  (agent+, CSRF, `withTenant`, form tokens never logged); the submitted date returns to the waiting run through
  `whatsapp_form_sessions.flow_run_id` / `node_key` (both exist).
- **Migration (likely, the only one tonight):** `whatsapp_forms` belongs to an account **and a number**
  (`whatsapp_config_id`, `waba_id`), so the calendar form is one per number, not per account. Mark it with an additive
  `system_kind text` column and a partial unique index `(account_id, whatsapp_config_id, system_kind) WHERE system_kind IS NOT NULL`,
  timestamp after `20270124000000_support_note_details` (or whatever is newest at branch time). A reserved form name
  would avoid the migration but is fragile (Q5).
- Tests: the handover's list (four languages, midnight edges in the business zone, closed days, attempts running out,
  fallback to typing while the form is not Ready, old steps unchanged, one account never uses another's form); the
  new routes in `cross-tenant.routes.integration.test.ts`.
- Risks: Meta review time (the form stays pending); a form under the wrong WABA (error 131009); the booking templates
  switch to the Date answer only after this lands (P3 already gives them Today / Tomorrow / Other date buttons).

### Row 12 — `feat/v1-p3-ai-instagram` (`KHAGA_AI_INSTAGRAM_HANDOVER.md` on P3)
- Size: ~300 lines. Backend: `POST /api/ai/generate-flow` accepts `channel: 'whatsapp'|'instagram'` (missing =
  WhatsApp; `'any'` and anything else 400); `generateFlowDraft` limits nodes to `flowNodesFor(channel)` and triggers to
  `flowTriggersFor(channel)`, and the parser / corrective retry refuses unsupported ones; `insertDraftFlow`
  (`flow-generator.ts` L572) sets `channel_scope`, status stays `draft`. UI: `useAiGenerate` sends the dialog's channel;
  the Khaga card shows on Instagram's start screen (Q6).
- Tests: unit (an Instagram goal yields only Instagram nodes and triggers; an unsupported node is refused or fixed by
  the retry; a missing channel means WhatsApp); integration (`channel_scope='instagram'`, `status='draft'`, the
  caller's `account_id`); cross-tenant read. No migration.
- Risks: AI credits unchanged (a quarter credit per attempt); goal, prompt and output are never logged.

### Row 13 — `feat/v1-p3-guided-setup-follow-up` (land first)
- Size: ~150 lines of backend + tests (its UI rides in 1a). Built on P3 with tests: `wizards.ts` (`ask_follow_up`,
  `follow_up_text`, `follow_up_hours` 1–23, default 22, strict body), `templates.ts` `commentLinkNodes` (tracked card →
  `smart_delay` → `link_click` condition → reminder message), `wizard-form.ts` reads it back; the default copy
  `Instagram.quickAutomations.defaults.commentLinks.followUp` in four locales.
- Port `wizards.ts`, the `commentLinkNodes` hunk of `templates.ts` (the `askDay` booking hunk may come too, with its
  `StarterFlows.dateChoice.*` keys), `wizards.test.ts`, `wizard-form.test.ts` if `wizard-form.ts` comes here, the
  locale key, a feature inventory row. Review the graph: the reminder stays inside Instagram's 24 h window (hours ≤ 23)
  and is skipped when any button on the card was opened.
- Tests: the two P3 test files; route test that unknown fields are still refused and follow-up off gives the old graph.
- Risks: low; a run waits up to 23 h per commenter (Smart delay jobs, queued).

### Khaga orb — `feat/v1-p2-khaga-orb` (owner: tonight, design only)
- Files: new `support/{khaga-sun-3d.tsx,khaga-flight.ts,khaga-reactions.ts}`; the `khaga-*` rules and keyframes in
  `studio.css`; `KhagaSupport.mood.*` in four locales; **hunks only** in `khaga-support.tsx` (bottom-right anchor,
  portal, flight, mood) and `support-button.tsx`. Main's `khaga-support.tsx` is far ahead of P2 (tickets, chip, notes,
  drafts, link, CSAT, unread): that logic stays unchanged; review the diff for any non-layout line.
- Tests: `sidebar.test.tsx`, `khaga-support-ui.test.tsx`, `e2e/khaga-support.spec.ts` (robot `khaga-robot`; the
  Support row stays `khaga-launcher`); with reduced motion he appears without flying; no `data-support-area` inside
  `src/components/support/` (`areas.test.ts` checks it).
- Risks: pointer listeners and Web Animations cost; panel position between 1024 and 1280 px; right-click closes Support.

## Order for tonight

13 → 1a → 1b → 2 (in 1a) → 5 → 3 → 4 → 6 → 12 → 11 → 7 → 8 → 9. The orb PR can go any time: it shares only
`studio.css` and `messages/*.json` with 1a/1b, both by hunk. A PR that edits `messages/*.json` merges origin/main
right before merging. Only row 11 (and possibly 6 or 9) adds a migration: take its timestamp at branch time, after the
newest folder in `prisma/migrations` on origin/main.

## Open-PR overlap (`gh pr list`, 2026-12-07) and work in flight

| PR / branch | Files | Overlap with P3 rows |
|---|---|---|
| #153 `docs/v1-p3-gap-report` | `docs/v1-ui/P3-GAP.md` | this report |
| `fix/broadcast-in-inbox` (pushed, no PR yet) | `messages/*.json` (+2 keys), `docs/architecture/bodhinox-functionality.md`, `docs/deployment/railway.md`, `inbox/message-thread.tsx`, `src/lib/broadcasts/**`, `src/lib/whatsapp/broadcast-*` | locales and the feature inventory only: whichever lands second merges origin/main first; no shared code |
| `feat/inbox-avatar-strip` (not pushed yet) | not visible on GitHub | P3 touches `inbox/{send-form-dialog,template-picker}.tsx` and `ui/*` by small hunks in 1a/1b: compare files once it is pushed |
| `feat/v1-p2-khaga-orb` (not pushed yet) | support files, `studio.css`, locales | shares `studio.css` and locales with 1a/1b by hunk |
| #94 `fix/db-tests-run-in-ci` | `cross-tenant.routes.integration.test.ts`, CI, three integration tests | rows 9 and 11 add routes to the same cross-tenant test |
| #141, #83, #82, #40 (Dependabot) | lock files | none |

## P2 status

- **Merged and live:** the Khaga Support panel (#150 backend, #151 UI), the ticketing link to the support app (#152),
  the screenshot structure fix (#154), the annotation location on page notes (#155; location, error codes, short
  report), the summary layout fix (#157), and Copy for Claude (in the support app repo, its PRs #5 and #6). Main also
  has the customer status messages and `support_update` notifications, server-side drafts with 30-day retention, CSAT,
  attachments, and the console ticket summary (`/platform/support`, `support-tickets-summary.tsx`).
- **Limited to 2 allowlisted workspaces** by owner choice (`KHAGA_SUPPORT_ENABLED` + `KHAGA_SUPPORT_ACCOUNTS`);
  P2-SUPPORT-PLAN §10.3 step 8 ("enable for all workspaces") is deliberately not done.
- **Not on main from `docs/v1-ui/P2-SUPPORT-PLAN.md`:** only the R2 / Later items, by plan: reporting dashboard,
  business-hours SLA, staff attachments, ClamAV scanning, full ticket merge, live presence, round-robin assignment,
  email / Slack notifications, AI for agents (C4 / S4). No R1 chat-side gap was found. Support-app items (S1–S3) live
  in the support app's repo and were only spot-checked.
- **Orb follow-up from P3:** not on main; `feat/v1-p2-khaga-orb` tonight (above).

## Questions for the owner

1. **Q1 Rows 7, 8, 9 have no P3 UI.** Backend plus a minimal System A UI tonight (an expiry field; a per-step
   "stopped" count in the existing step stats), or backend only with the UI hidden until System B designs it?
   *Recommended: backend + minimal UI for 7 and 9; row 8 backend only, UI from System B.*
2. **Q2 Row 4.** P3's Basic does not use a template override. Ship the override with a "WhatsApp default reply"
   ready-made, or backend only? *Recommended: backend + the ready-made.*
3. **Q3 Row 6 "more WhatsApp triggers".** Which ones? WhatsApp already has every flow trigger except Instagram's own.
   *Recommended: no new trigger tonight; open the four logic steps only.*
4. **Q4 Row 1 split** into 1a (lists, Basic, Keywords, Guided setup) and 1b (flow editor)? *Recommended: yes.*
5. **Q5 Row 11 calendar form:** one per WhatsApp number (forms belong to a WABA), marked by an additive
   `system_kind` column? *Recommended: yes; it is the one migration tonight.*
6. **Q6 Row 12 Instagram start screen:** with the Khaga card on Instagram, Guided setup becomes a fourth card or sits
   beside Templates? *Recommended: a fourth card.*
7. **Q7 Labels:** "Stopped" → "Paused", "Archive" → "Move to Trash", "Execution logs" → "Runs", "Publish" →
   "Set live", "deal" → "lead". *Recommended: take them all.*
8. **Q8 Date answer open points** (handover): "24/12" means the next 24 Dec; the friendly date follows the
   customer's language; "next 7 days" off by default. *Recommended: yes to all three.*

## Progress

| Phase | Module | Branch | PR | Migration | Tests | Merged |
|---|---|---|---|---|---|---|
| P3 | Gap report (refreshed, 2811375b) | docs/v1-p3-gap-report | #153 | – | – | |
| P3 | Guided setup follow-up (row 13) | feat/v1-p3-guided-setup-follow-up | | – | | |
| P3 | Automation lists (row 1a, + row 2 test) | feat/v1-p3-automation-ui-shell | | – | | |
| P3 | Flow editor (row 1b) | feat/v1-p3-flow-editor | | – | | |
| P3 | End step check (row 5) | feat/v1-p3-end-node | | – | | |
| P3 | Copy to other channel (row 3) | feat/v1-p3-copy-channel | | – | | |
| P3 | Template trigger override (row 4) | feat/v1-p3-template-trigger | | – | | |
| P3 | WhatsApp logic steps (row 6) | feat/v1-p3-whatsapp-logic | | – (unless Q3) | | |
| P3 | Khaga AI on Instagram (row 12) | feat/v1-p3-ai-instagram | | – | | |
| P3 | Date answer (row 11) | feat/v1-p3-date-answer | | `whatsapp_forms.system_kind` (Q5) | | |
| P3 | Data collection (row 7) | feat/v1-p3-data-collection | | – | | |
| P3 | AI step (row 8) | feat/v1-p3-ai-step | | – | | |
| P3 | Metrics drill-down (row 9) | feat/v1-p3-metrics | | index only if needed | | |
| P3 | Rules into Flows (row 10) | – | – | – | – | skipped (owner) |
| P2 | Khaga orb follow-up (from P3) | feat/v1-p2-khaga-orb | | – | | |
