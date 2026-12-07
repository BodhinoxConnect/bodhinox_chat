# V1 UI change — P3 gap report (Automation)

Reference branch: `origin/V1_UI_Change_P3` (b70ab511), read-only. P3's own content is one commit,
20f77b25 "ManyChat-style Automation section and flow builder"; the other commits on the branch are the P2 support
commits and runbook docs, identical in content to `origin/V1_UI_Change_P2`. So `git diff origin/V1_UI_Change_P2
origin/V1_UI_Change_P3` is exactly what P3 adds: **52 files, +3,279 / −1,132**, all under `src/app/(dashboard)/automation`,
`src/components/{automation,automations,flows,sequences}`, `src/components/layout/sections.ts` and three e2e specs.

How this was checked (2026-12-07, System A, worktree on origin/main 789e7b1e, after P2 #150/#151):
- Every P3 hunk read. For each of the 52 files, main's blob was compared with P2's: **main equals the P2 base for
  every file P3 changes** (no P1/P2 PR touched them), so the P3 hunks apply to main as they are.
- Every `@/…` import in P3's new and changed files resolves on main, and every named import from a file P3 does not
  change exists on main (scripted check). The only missing modules are P3's own new files.
- Every API the P3 UI calls was looked up on main with its role check: `GET/POST /api/flows`, `GET /api/flows?channel=`,
  `POST /api/flows/[id]/duplicate`, `GET /api/flows/[id]/versions/[versionId]`, `GET/POST /api/flows/folders`,
  `GET /api/automations`, `GET /api/automations/[id]`, `GET /api/whatsapp/ice-breakers`, `GET /api/instagram/home`,
  `GET /api/sequences`. **All exist.** Mutations go through `src/proxy.ts` (`assertMutation`: Origin + CSRF for every
  cookie-authenticated `/api` write) and the routes' own `requireRole`.
- Locales: P3 changes no `messages/*.json` (its keys were already in the P1 reference snapshot, and P1 left them out of
  main). The key sets were compared namespace by namespace, main vs the P3 tip (below).
- Not run: no `npm ci`, build, tests, database or browser (machine RAM). "Breaks" below means found by reading.

## Headline

1. **P3 is UI only and needs no new API to land.** Every screen reads and writes through routes main already has.
   No migration is needed for guide rows 1–4.
2. **Guide rows 2 and 5 are already done on main.** `GET /api/sequences` returns `open_rate` and `ctr` per sequence
   (`listSequences`, `src/lib/sequences/store.ts`), and the `end` step is in main's add-step list and engine
   (`endRun(..., "completed", "end_node")`, and an empty next step on most steps ends the run as completed).
3. **Guide rows 4 and 6–9 have no UI on P3.** No P3 code sends a trigger override, a Data Collection editor, an AI chat
   builder or a metrics drill-down. The only one with P3 UI is row 6: P3 opens Actions / Randomizer / Smart delay /
   Google Sheets in WhatsApp flows' step menu (`nodeTypesForScope`). Rows 4, 7, 8 and 9 are new features beyond the
   reference: decision Q3.
4. **One P3 piece must land with a P1 hold.** P3 deletes `AutomationHubRail` from `flow-list.tsx`, which main's
   `/instagram/basics` page still imports. The P1 hold (Instagram Basics → redirect to `/automation/basic?channel=instagram`)
   has to land in the same PR, together with the other three P1 holds (Analytics link to `/automation/sequences`, Home
   "See all" `?new=1`, shell-test `basic` lines).
5. **P3's own tests are stale in two places:** `sections.test.ts`/`page-search-navigation.test.ts` on the reference
   expect `['automation', 'basic', 'instagramTools']`, but P3's `sections.ts` makes five tabs
   (`myAutomations`, `basic`, `keywords`, `sequences`, `rules`) and drops `instagramTools`; and
   `e2e/automation-list.spec.ts` opens `/automation?kind=rule`, which P3's page now redirects to `/automation/rules`.
6. **Help articles go stale.** `docs/user-guide.md:97` describes "All / Flows / Rules / Sequences"; P3 replaces that.
   Updating it means regenerating `src/lib/support/help-articles.json` (P2's `help.test.ts` compares them).
7. **Item 10 (Rules into Flows) is BLOCKED** until the owner says yes. It is the only P3 row with database and engine
   risk: it touches the one-active-run-per-conversation index. See its own section.

## What P2 already put on main that P3 touches

| P2 on main | P3 touches it? | Note |
|---|---|---|
| `src/lib/support/**`, `src/app/api/support/**`, `src/app/api/platform/support-inbox/**` | No | — |
| `src/components/support/**` (panel, `SupportLauncher`, page notes) | No | Page notes (`annotation-meta.ts`) name elements by `aria-label`/heading only (R3 fix): the new Automation rows carry automation names, not customer data |
| Sidebar Support row (`sidebar.tsx` `<li><SupportLauncher/></li>` after Settings) | No (P3 does not change `sidebar.tsx`) | P3 changes `sections.ts` (Automation tabs) only; `sidebar.test.tsx` keeps P2's Support row assertions |
| `src/lib/support/help-articles.json` built from `docs/user-guide.md` (+3 docs) | Indirectly | Any P3 PR that edits those docs reruns `npx tsx scripts/build-help-articles.ts` |
| `messages/*.json` `KhagaSupport`, `Platform.supportInbox` | No | P3 adds other namespaces; open PR #152 also edits the four locale files (merge origin/main before merging) |
| Migrations up to `20270122000100_khaga_support_validate` (+ #152: `20270123000000/…0100_support_link`) | Only item 10 | Any P3 migration takes a timestamp after the newest on main at the time (after `20270123000100` if #152 merges first) |

P3 changes nothing P2 added, and P2 changes nothing P3 changes.

## What P3 contains

### Automation section tabs (`sections.ts`, 5 tabs, both channels in each)

| Tab | Path | Page | Lists |
|---|---|---|---|
| My Automations | `/automation` | `FlowList kind="flow"` | flows; `?kind=rule`/`?kind=sequence` redirect to the tabs below; `?new=1` opens the gallery |
| Basic | `/automation/basic` | `AutomationBasics` | each channel's always-on replies (accordion; `?channel=` opens one) |
| Keywords | `/automation/keywords` | `KeywordList` | every keyword that starts a flow or rule, with clash warnings |
| Sequences | `/automation/sequences` | `FlowList kind="sequence"` | sequences with Sent/Open rate/CTR |
| Rules | `/automation/rules` | `FlowList kind="rule"` | rules |

`activeTab` maps old URLs: `/{wa,ig}/automations/*` → Rules, `/{wa,ig}/sequences/*` → Sequences, Instagram
basics/default-reply/conversation-starters/menu/subscription → Basic, other `/instagram/*` (not inbox) → My Automations.
The "Instagram tools" tab is gone.

### Screens and features

| Screen | Feature | UI files | Data it shows / saves | Existing API? | Missing backend | Migration? | Tests needed | Status |
|---|---|---|---|---|---|---|---|---|
| Automation tabs | Five tabs, old-URL mapping | `sections.ts`, 4 new `page.tsx`, `automation/page.tsx` | — | n/a | — | No | `sections.test.ts`, `page-search-navigation.test.ts` rewritten for 5 tabs (reference tests are stale, R1) | UI only |
| My Automations | Rows as a sentence with chips (trigger-sentence), status pill (Live/Testing/Stopped/Draft/Archived), runs, CTR (flows), modified, Live switch | `flow-list.tsx`, `automation-items.ts`, `trigger-sentence.tsx` | flows, rules, sequences, folders | Yes (`/api/flows`, `/api/automations`, `/api/sequences`, `/api/flows/folders`) | — | No | `automation-items.test.ts`, `trigger-sentence.test.tsx` (ship); e2e `automation-list.spec.ts` fixed for `/automation/rules` (R2) | ready |
| My Automations | Trigger filter grouped by channel (`instagram:ig_comment`), kind chip | `automation-items.ts` (`triggerKeys`, `triggerOptions`, `parseTriggerFilter`) | — | n/a | — | No | ships in `automation-items.test.ts` | UI only |
| My Automations | "Copy to Instagram / WhatsApp" (row menu and editor ⋮) | `flow-list.tsx`, `header.tsx` | new draft flow | Yes: `POST /api/flows/[id]/duplicate {channel_scope}` (agent+) | Offered only when the other channel has the flow's one trigger and every step; extra triggers make it hidden (R4) | No | unit test of `canConvert`; route test for channel copy | ready (gated); backend upgrade = row 3 |
| New automation | Gallery (rail By goal / By trigger / Use cases, Recommended, Quick vs Flow cards, detail view), Start from scratch, Blank rule / Blank sequence, AI banner (WhatsApp) | `new-automation-dialog.tsx`, `template-gallery.tsx` | flow templates (`meta.goals/recommended/kind` already on main), rule templates | Yes (`/api/flows/templates`, `POST /api/flows`, `/api/automations`, `AiGenerateDialog`) | — | No | `template-gallery.test.tsx` (ships); e2e New automation footer (R5) | ready |
| Basic › WhatsApp | Default reply, Welcome, Off-hours = the newest live flow/rule with that trigger; Live switch; Set up creates a draft flow (`default_reply`/`outside_hours`) or opens the welcome rule template | `automation-basics.tsx`, `basics.ts` | flows, rules | Yes (`POST /api/flows` accepts both triggers on WhatsApp) | — | No | `basics.test.ts` (ships); render test: viewer sees no switch | ready |
| Basic › WhatsApp | Ice breakers count, edited in place (`IceBreakersCard`); Opt-out (STOP/START) "Always on" | `automation-basics.tsx` | ice breakers | Yes (`GET /api/whatsapp/ice-breakers`; card's own save is admin) | — | No | — | ready |
| Basic › Instagram | States from Instagram home; story-mention reply from its starter (draft); "Say hi to new followers" unavailable | `automation-basics.tsx` | IG home summary | Yes (`GET /api/instagram/home`, `POST /api/flows {template_slug}`) | — | No | — | ready (replaces `/instagram/basics`, P1 hold) |
| Keywords | Keyword, match, where (DM/comment/story/Live), starts, status; clash = another live automation, same channel, place and word; New keyword → draft keyword flow | `keyword-list.tsx`, `keyword-rows.ts` | flows, rules | Yes | — | No | **add** `keyword-rows.test.ts` (none on P3): clash, exclude, regex/intent skipped, `any` channel | ready |
| Sequences | Columns Sent / Open rate / CTR; timeline table in the editor (when, Sent, Clicks, Open rate, CTR, switch, ⋮ move/remove) | `flow-list.tsx`, `sequence-editor.tsx`, `automation-items.ts` | sequence stats | **Yes, already on main** (`listSequences`/`getSequence` return `open_rate`, `ctr`) | — (guide row 2 is done) | No | add list assertion for `open_rate`/`ctr` to `sequences.integration.test.ts` | ready |
| Rules | Rules list; rule editor "Insights" tab (runs, last run, run-log link); new rule opens its trigger | `flow-list.tsx`, `automation-builder.tsx`, `rule-phone-preview.tsx`, `edit-automation.tsx` | `automations.execution_count`, logs | Yes (`GET /api/automations/[id]`) | — | No | render test for Insights | ready |
| Flow editor | When… card replaces the Start node (old Start steps fold into it); "Choose first step" card; opens at 100% on the trigger | `flow-canvas.tsx`, `canvas-layout.ts`, `flow-builder.tsx` | flow graph (unchanged format) | Yes | — | No | e2e `flows.spec.ts` updated; unit test: folding keeps `entry_node_id`/Start's next | UI only |
| Flow editor | Step picker: tiles, Content (messages/questions/shop/other), AI step, Logic, Extras; notes | `canvas-extras.tsx` | — | n/a | — | No | `canvas-extras.test.ts` (ships, no accordion) | UI only |
| Flow editor | Logic steps (Actions, Randomizer, Smart delay, Sheets) on **WhatsApp** | `flow-editor-state.tsx` (`nodeTypesForScope`) | — | engine claims support (`capabilities.ts` `yes`) | WhatsApp engine proof (guide row 6) | No | integration: each step runs on a WhatsApp run | **hold for row 6** (keep main's line in the shell PR) |
| Flow editor | Trigger picker in sections (channel, Contact events), "Works alone", match-mode chips | `triggers/*`, `trigger-fields.tsx` | — | n/a | — | No | `trigger-stack.test.ts`, `trigger-fields.test.ts` (ship) | UI only |
| Flow editor | Set live walks through errors (toast + jump); IG→WA hand-over warning | `go-live.ts`, `flow-editor-state.tsx`, `header.tsx`, `version-bar.tsx` | — | publish validator unchanged | — | No | `go-live.test.ts` (ships) | UI only |
| Flow editor | ⋮ menu (Save now, Duplicate, Runs, Test mode, Versions, Revert, Pause, Archive, Delete); "Testing" pill when a draft has test numbers/usernames; Revert puts the live version back into the draft (WhatsApp only; publish is still needed) | `header.tsx`, `version-bar.tsx`, `flow-settings.tsx` | `test_numbers`, `test_usernames`, versions | Yes | — | No | `version-bar.test.tsx`, `flow-settings.test.tsx` (ship); e2e `flow-versions.spec.ts` (Versions in ⋮) | ready |
| Flow preview | `{{contact.name}}` etc. shown as highlighted sample values | `flow-preview.tsx` | — | n/a | — | No | test that unknown placeholders stay as written | UI only |
| Wording | Sentence-case trigger names, "deal" → "lead", "node" → "step", "Publish" → "Set live", "AI reply" → "Khaga reply" | locales | — | n/a | — | No | locale completeness (4 languages) | UI only (Q2) |

### Locales (all four files, by hunk)

| Namespace | Keys P3 adds | Values P3 changes | Keys only main has |
|---|---|---|---|
| `Sidebar` | 3 (`myAutomations`, `basic`, `keywords`) | — | — |
| `AutomationBasics` | 23 (new) | — | — |
| `AutomationKeywords` | 40 (new) | — | — |
| `AutomationList` | 62 | 2 (`dialog.scratchHint/Desc`) | 11 (`dialog.type`, `dialog.hints.*`, `templateKind`, `flowTemplates`, …): used only by main's old dialog, remove with it |
| `Automations` | 12 (`builder.quick.*`) | 29 (sentence case, deal → lead) | 4 (`hub.*`): used only by `AutomationHubRail`, remove with it |
| `Flows` | 50 (`goLive`, `matchModes`, `versions.revert*`, `multiTrigger.*`, `canvas.*`, …) | 50 (sentence case, lead, step, Set live) | — |
| `StarterFlows` | 5 (`instagram5.kinds.guided`, …) | 2 (`journey_router.*`: **keep main's**, newer) | — |
| `AiFlowGenerator` | — | — | — |

## Modules and proposed PRs (one per module)

Sizes are P3 lines added (locales per file × 4).

| # | Branch | DB / backend | UI (from P3) | Size | Status |
|---|---|---|---|---|---|
| 1a | `feat/v1-p3-automation-tabs` | none | tabs, 4 pages, My Automations / Sequences / Rules lists, Basic, Keywords, New automation gallery, sequence editor, rule Insights; the four P1 holds; locales `Sidebar`, `AutomationBasics`, `AutomationKeywords`, `AutomationList`, `Automations`, `StarterFlows` | ~2,000 | ready |
| 1b | `feat/v1-p3-flow-editor` | none | canvas, step picker, triggers, header/version bar, go-live, preview, flow settings, Copy to other channel; locales `Flows`; **without** the WhatsApp logic-steps line | ~1,300 | ready (after 1a) |
| 2 | (`feat/v1-p3-sequence-stats`) | already on main | folded into 1a | — | **won't do as its own PR** (Q1) |
| 3 | `feat/v1-p3-copy-channel` | duplicate route: keep `extra_triggers`, map triggers to the target channel, unsupported steps → draft + issues, insert flow + nodes in one transaction | widen `canConvert` | ~250 | optional (Q4) |
| 4 | `feat/v1-p3-template-trigger` | template create accepts a trigger override | none on P3 | ~100 | not needed by P3 UI (Q3) |
| 5 | `feat/v1-p3-end-node` | verify: every step with an empty next ends "completed" (not `missing_next_node` failed) | none (End already in the picker) | tests only | verify (Q3) |
| 6 | `feat/v1-p3-whatsapp-logic` | WhatsApp proof for Actions/Randomizer/Smart delay/Sheets; Smart delay > 24 h warning (template needed); more WhatsApp triggers | the `nodeTypesForScope` line held from 1b | ~300 | needs backend |
| 7 | `feat/v1-p3-data-collection` | `collect_input` saves to a contact field; reply types; expiry | not on P3 (new UI) | M | new feature (Q3) |
| 8 | `feat/v1-p3-ai-step` | goal/tasks/extraction into fields; "Start with AI chat" | not on P3 (new UI) | M | new feature (Q3) |
| 9 | `feat/v1-p3-metrics` | per-step drill-down (runs that passed / stopped, by step) | not on P3 (`node-stats` exists) | M | new feature (Q3) |
| 10 | `feat/v1-p3-rules-into-flows` | see below | hide Rules / banner | L | **BLOCKED: owner's yes** |

Order: 1a → 1b → 6 → (3) → 10 (if yes). 1a and 1b both edit `messages/*.json` at different namespaces;
the second re-merges origin/main. Nothing in 1a/1b needs a migration, so no timestamp coordination with System B.

### Module 1a — file list

- Whole (new): `src/app/(dashboard)/automation/{basic,keywords,sequences,rules}/page.tsx`,
  `src/components/automation/{automation-basics.tsx,basics.ts,basics.test.ts,keyword-list.tsx,keyword-rows.ts,trigger-sentence.tsx,trigger-sentence.test.tsx}`.
- Whole (changed, main = P2 base): `src/app/(dashboard)/automation/page.tsx`, `src/components/automation/{automation-items.ts,automation-items.test.ts,new-automation-dialog.tsx}`,
  `src/components/automations/{automation-builder.tsx,edit-automation.tsx,rule-phone-preview.tsx}`, `src/components/flows/flow-list.tsx`,
  `src/components/flows/{template-gallery.tsx,template-gallery.test.tsx}`, `src/components/sequences/sequence-editor.tsx`,
  `src/components/layout/sections.ts`, `e2e/automation-list.spec.ts`.
- Delete: `src/components/automations/automation-list.tsx` (no importer on main).
- P1 holds (from `origin/V1_UI_Change_P1`, by hunk): `src/app/(dashboard)/instagram/basics/page.tsx` → redirect
  (required: P3 removes `AutomationHubRail`); `src/components/analytics/insights/campaigns-tab.tsx` → `/automation/sequences`;
  Home template carousel "See all" → `?new=1` and `home-checklist.test.tsx` (drop the "waits for P3" assertion);
  `sections.test.ts` / `page-search-navigation.test.ts` written for the five tabs (not the stale reference lines).
- Docs: `docs/user-guide.md` Automation paragraph + regenerate `help-articles.json`; feature inventory row; no runbook change.

### Module 1b — file list

`src/components/flows/{canvas-extras.tsx,canvas-extras.test.ts,canvas-layout.ts,flow-builder.tsx,flow-canvas.tsx,flow-editor-shell.tsx,flow-editor-state.tsx,flow-preview.tsx,flow-settings.tsx,flow-settings.test.tsx,forms/use-pickers.ts,go-live.ts,go-live.test.ts,header.tsx,shared.tsx,trigger-fields.tsx,trigger-fields.test.ts,version-bar.tsx,version-bar.test.tsx}`,
`src/components/flows/triggers/{ig-keyword-editor.tsx,ig-trigger-fields.tsx,match-mode-chips.tsx,trigger-form.tsx,trigger-stack.tsx,trigger-stack.test.ts}`,
`e2e/flows.spec.ts`, `e2e/flow-versions.spec.ts`. In `flow-editor-state.tsx` keep main's `nodeTypesForScope` body
(Stage 5 steps on Instagram only) and the matching `canvas-extras.test.ts` expectation, until row 6.

## Backend, API and security review (CLAUDE.md rules)

| Route the P3 UI calls | Who | Check on main | Verdict |
|---|---|---|---|
| `GET /api/flows`, `GET /api/automations`, `GET /api/sequences` | any member (viewer) | signed-in member (`requireUser` / session user; `requireRole('viewer')` for sequences) and RLS by `account_id`; `withTenant` in `listSequences` | ok |
| `POST /api/flows` (Basic set-up, new keyword, scratch, template) | agent+ | `requireRole('agent')`, proxy CSRF/Origin, `parseChannelScope`, trigger-per-channel check | ok |
| `POST /api/flows/[id]/duplicate` (Copy to other channel) | agent+ | `requireRole('agent')`, RLS read (other tenant → 404), secret `api_request` steps need admin, new copy is a draft with no test numbers | ok; **R4**: drops `extra_triggers`, flow + nodes not in one transaction (compensating delete) |
| `GET /api/flows/[id]/versions/[versionId]` (Revert) | any member | existing route; Revert changes only the draft (autosave = PUT agent+) | ok |
| `GET/POST /api/flows/folders` | viewer / agent+ | existing | ok |
| `GET /api/whatsapp/ice-breakers`, `GET /api/instagram/home` | any member | existing | ok |
| Live switch (`setLive`) | agent+ | existing activate/publish routes with the publish validator | ok |

Nothing new reaches the browser: no tables, raw SQL, tokens or worker flags. No customer content is logged
(P3 adds no server code). No background task is added in 1a/1b, so the queue-before-acknowledge rule is untouched.

## Item 10 — Rules into Flows (BLOCKED until the owner says yes)

**Status: BLOCKED.** Nothing of this row is built, branched or migrated until the owner answers in chat.

### What it changes

1. **Flow triggers** `tag_removed`, `field_changed`, `conversation_assigned`, and a new **date-field** trigger
   (birthday/reminder: a contact date field, the workspace time zone, optionally yearly). Today these exist only on
   rules (`src/lib/automations/engine.ts` `CONTACT_EVENT_TRIGGERS`, `tag-write.ts`, `field-write.ts`); flows have no
   trigger for them (`FLOW_TRIGGER_CHANNELS` in `src/lib/channels/capabilities.ts`).
2. **Event flows run alongside an active chat run.** Today `idx_one_active_run_per_conversation`
   (`20261102100500_flow_runs_active_per_conversation`) allows one active run per conversation, and
   `startFlowsForEvent` answers "conflict" while one runs.
3. **Not from bulk actions** (bulk tag/field/import already skip `tag_added` rules; the new flow triggers must too),
   and **at most once per 30 s per contact** per flow.
4. **UI:** the Rules tab hidden for workspaces with no rules; a banner "Rules are moving into Flows" for the rest.
   Later and asked separately: Convert-to-flow (draft, check, switch, undo), then retire Rules with notice.

### Data and migration needs

- Widen `flows_trigger_type_check` (two migrations, `NOT VALID` then `VALIDATE`, as `20261205006000/6100` did).
- `flow_runs.run_kind text NOT NULL DEFAULT 'chat'` (`'chat' | 'event'`) and the unique active-run index rebuilt as
  `… WHERE status='active' AND run_kind='chat'` (built `CONCURRENTLY` in its own migration, then the old one dropped),
  so event runs do not block or get blocked by a chat run.
- Date-field trigger: a dedupe table `flow_date_trigger_fires (account_id, flow_id, contact_id, occurrence_key, fired_at)`,
  unique on `(account_id, flow_id, contact_id, occurrence_key)`, FORCE RLS, worker-only writes; a cron job enqueues
  the day's matches (queue before acknowledge), and the start's inbound id is the occurrence key, so a retry finds
  the run it started.
- 30 s throttle: reuse the start's inbound id (`event:<kind>:<contact>:<30 s bucket>:<flow>`), no new table.
- **No conversion of existing rules in this row.** Rules keep running exactly as now; nothing is copied or deleted.
- `schema.prisma`, `schema-inventory.json`, `cross-tenant.routes.integration.test.ts`, `rls-sweep` unchanged allowlist.

### Risks

- **Durability — two runs in one conversation.** A chat run waiting on a reply (`collect_input`, buttons, AI turns)
  and an event run that also asks something would fight over the next inbound message. Mitigation: the validator
  refuses event-triggered flows with any waiting step (reply, Smart delay, AI multi-turn); event runs send and end.
- **Loops.** A flow that removes a tag could start a `tag_removed` flow that adds it back. Reuse the rules engine's
  loop guard (originating-event marker) and the 30 s per-contact throttle; integration test with a two-flow loop.
- **Message bursts / Meta limits.** Bulk tag changes must not fan out (test: bulk remove-tag on 1,000 contacts starts
  0 runs). Event flows outside the 24 h window need a template step, as WhatsApp event flows do today.
- **Tenancy.** New table with FORCE RLS and `account_id`; tests: another workspace's tag/field event never starts a
  flow; viewer cannot create one.
- **Hiding Rules too early.** A workspace with no rules that later needs "tag removed" would have no way to build it
  if the tab is hidden before flows gain the trigger. So the triggers land before the hide.
- **Index rebuild on a hot table.** `flow_runs` is written on every message: `CREATE UNIQUE INDEX CONCURRENTLY`
  in its own migration, verified on the test database first.

### Rollback path

- Flag `AUTOMATION_RULES_INTO_FLOWS_ENABLED` (default off; `docs/release/feature-flags.md` row), like
  `INSTAGRAM_SHARE_TO_STORY_ENABLED`: off hides the new triggers in the picker, the event path ignores them
  (flows stay stored, never fire), and the Rules tab and builder show for everyone.
- Migrations are additive: the widened check and `run_kind` (default `'chat'`) are harmless with the flag off.
  If the index change itself misbehaves, a follow-up migration recreates the original index (only after
  archiving event runs that are active at that moment); deploys keep the rollback tag per release.
- Rules are never converted or deleted in this row, so turning the flag off restores today's behaviour fully.

### Recommendation

**Yes, in two PRs, with the flag off by default:** 10a engine (new flow triggers, `run_kind`, throttle, bulk
exclusion, date-field trigger, tests), then 10b UI (hide Rules for workspaces with no rules, banner for the rest).
Event flows may only send (no waiting steps). **Not now:** Convert-to-flow and retiring Rules: ask again after
10a/10b have run on live workspaces for a few weeks. Before 10b, count rules per workspace from the console
(not checked here: no production access).

## Open decisions for the owner

1. **Q1 Module split for the shell.** Guide row 1 is ~3,300 lines. *Recommended: two PRs, 1a (tabs, lists, Basic,
   Keywords, gallery, sequences) then 1b (flow editor); fold guide row 2 (sequence stats) into 1a, since main's API
   already returns them.*
2. **Q2 Wording.** P3 renames in Automations/Flows: sentence-case trigger names, "deal" → "lead", "node" → "step",
   "Publish" → "Set live" / "Update live", "AI reply" → "Khaga reply". *Recommended: take them all; "lead" matches
   main's Pipelines and Contacts wording since P1, "Khaga" matches D5.*
3. **Q3 Guide rows 4, 5, 7, 8, 9.** P3 has no UI for them (4: trigger override; 7 Data Collection; 8 AI step / AI chat;
   9 metrics drill-down) and row 5 (End) is already on main. *Recommended: row 5 = one tests-only PR (empty next
   ends "completed" for every step type); rows 4, 7, 8, 9 = "won't do in P3 (user said)" and move to the backlog as
   features of their own, each with its own gap and plan.*
4. **Q4 Copy to other channel.** P3's UI offers it only when the copy needs no change (one trigger the other channel
   has, every step supported), using today's duplicate route. *Recommended: ship that gated UI in 1b; do row 3 later
   for flows with extra triggers, and fix now (in 1b, small) that Duplicate drops `extra_triggers` and copies flow +
   nodes outside one transaction (R4).*
5. **Q5 WhatsApp logic steps (row 6).** *Recommended: keep them Instagram-only in 1b; open them on WhatsApp only with
   row 6's integration proof (each step on a WhatsApp run, Smart delay > 24 h shows "needs a template").*
6. **Q6 Instagram Basics page.** P3 removes the rail it uses. *Recommended: take the P1 redirect to
   `/automation/basic?channel=instagram` in 1a (already agreed as a P3 hold).*
7. **Q7 Rules tab for viewers and empty workspaces now.** Before item 10, P3 always shows Rules. *Recommended: show it
   as P3 does until 10b.*
8. **Q8 Item 10.** See its section. *Recommended: yes to 10a + 10b behind a flag; no to Convert/retire for now.*

## Risks found by reading

- **R1 Stale shell tests on the reference.** `sections.test.ts` and `page-search-navigation.test.ts` on P3 expect
  `basic` + `instagramTools`; P3's `sections.ts` has five tabs without `instagramTools`. Rewrite both for the five
  tabs and the new `activeTab` mapping (`/instagram/basics` → Basic, `/whatsapp/sequences/x` → Sequences,
  `/whatsapp/automations/x` → Rules, `/instagram/home` → My Automations).
- **R2 e2e `automation-list.spec.ts`** goes to `/automation?channel=whatsapp&kind=rule` and expects a `kind-filter`
  chip; P3's page redirects that URL to `/automation/rules`. Point the spec at `/automation/rules?channel=whatsapp`
  and assert the Rules tab.
- **R3 `AutomationHubRail` removed.** Main's `src/app/(dashboard)/instagram/basics/page.tsx` imports it: the P1
  redirect must land in the same PR or the build breaks.
- **R4 Duplicate route.** Copies `trigger_type`/`trigger_config` but not `extra_triggers`; a duplicated multi-trigger
  flow silently loses triggers (also on main today). Flow insert and node insert are two statements with a
  compensating delete. Fix: copy `extra_triggers` (re-validated for the target channel) inside one `withTenant`
  transaction; route test with extra triggers and with a node insert failure.
- **R5 "Known to break" tests** (HANDOFF): add-step accordion (`data-open`, `openGroup`) gone; New Automation footer AI
  button now a banner; sentence-case trigger names; preview sample values; flow-list columns. P3 updates
  `canvas-extras.test.ts` and the three e2e specs; check `flow-list`/`new-automation` unit tests and any e2e that
  clicks "Publish" (now "Set live").
- **R6 Help articles.** `docs/user-guide.md:97` and the regenerated `help-articles.json` must change together (P2
  `help.test.ts`).
- **R7 Locale clean-up order.** Keys only main has (`AutomationList.dialog.*` hints, `Automations.hub.*`) are used by
  the old dialog and `AutomationHubRail`: remove them in the PR that removes those components, not before.
  `StarterFlows.journey_router.*`: keep main's values.
- **R8 Keyword clash is advisory.** It warns, it does not stop two live flows; the engine's existing keyword priority
  decides. Wording must not promise more.
- **R9 Basic "Set up" for default reply/off-hours** creates a draft with `frequency: once_per_24h`; WhatsApp
  `default_reply` and `outside_hours` flows still need the publish validator to pass before going live (Live switch
  surfaces the problems count). No backend change.
- **R10 Open PR #152** (P2 C3, support link) edits `messages/*.json`, `e2e/khaga-support.spec.ts` and adds migrations
  `20270123000000/…0100`: merge origin/main before merging 1a/1b; item 10's migrations go after whatever is newest.
- **R11 Sequences on Instagram while Instagram sequences are off.** The dialog hides "Blank sequence" on Instagram
  unless Instagram's sequences are on; `listSequences` already filters by `visibleChannels()`. Keep both.

## Tests needed

1a: `sections.test.ts`, `page-search-navigation.test.ts` (R1); `basics.test.ts`, `automation-items.test.ts`,
`trigger-sentence.test.tsx`, `template-gallery.test.tsx` (ship); new `keyword-rows.test.ts`; render test that a viewer
sees no Live switch / Set up on Basic; `home-checklist.test.tsx` (`?new=1`); `sequences.integration.test.ts` list
asserts `open_rate`/`ctr`; `help.test.ts` after regenerating; e2e `automation-list.spec.ts` (R2) and a smoke over the
five tabs (light, dark, 320 px).

1b: `canvas-extras.test.ts` (with Logic Instagram-only), `flow-settings.test.tsx`, `go-live.test.ts`,
`trigger-stack.test.ts`, `trigger-fields.test.ts`, `version-bar.test.tsx` (ship); folding a Start step keeps the
graph; duplicate route with `extra_triggers` and atomic copy (R4); e2e `flows.spec.ts`, `flow-versions.spec.ts`.

Row 6: WhatsApp integration runs for Actions, Randomizer, Smart delay (and > 24 h → template needed), Sheets.

Item 10 (if yes): tenancy (another workspace's events never start a flow), viewer refused, bulk change starts 0 runs,
30 s throttle, two-flow loop stops, event run alongside a waiting chat run never consumes its reply, retried date-field
job starts one run, flag off → nothing fires.

Every PR: `npm run typecheck`, `npm run lint`, `npm run test:all:local`, `npm run build`; `graphify update .`.

## Progress

| Phase | Module | Branch | PR | Migration | Tests | Merged |
|---|---|---|---|---|---|---|
| P3 | Gap report | docs/v1-p3-gap-report | (this PR) | – | – | |
| P3 | Automation tabs (1a, + row 2) | feat/v1-p3-automation-tabs | | – | | |
| P3 | Flow editor (1b) | feat/v1-p3-flow-editor | | – | | |
| P3 | End step verify (row 5) | feat/v1-p3-end-node | | – | | |
| P3 | WhatsApp logic (row 6) | feat/v1-p3-whatsapp-logic | | – | | |
| P3 | Copy channel (row 3) | feat/v1-p3-copy-channel | | – | | |
| P3 | Rules into Flows (row 10) | feat/v1-p3-rules-into-flows | | BLOCKED | | |
