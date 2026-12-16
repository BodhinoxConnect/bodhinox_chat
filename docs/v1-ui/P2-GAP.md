# V1 UI change — P2 gap report (Khaga Support)

Reference branch: `origin/V1_UI_Change_P2` (f016c346), read-only. Its history on top of main's old base fc82896c is
the P1 reference commit ae823cbc, three runbook-doc commits, and three P2 commits:

| Commit | What it does |
|---|---|
| 9bee8214 | Khaga Support messenger + console Support inbox (42 files, +4,511) |
| 9157e3e5 | Round floating launcher bottom right, 3D sun removed (`khaga-sun-3d.tsx`, `studio.css` block deleted) |
| f016c346 | Final: **Support** as a sidebar row below Settings; Home panel fits without scrolling |

So `git diff ae823cbc origin/V1_UI_Change_P2` is exactly what P2 adds on top of P1: 48 files, +4,714 / −102.

How this was checked (2026-12-07, System A, worktree on origin/main c315ceda):
- Every P2 hunk read; every helper the P2 code imports looked up on main (`requireSession`/`assertMutation`,
  `withTenant`, `platformAiRuntime`, `generateReply`, `redactForProvider`, `stripUnlistedUrls`, `NO_ANSWER_SENTINEL`,
  `requirePlatformAdmin`, `platformApi`/`usePlatformData`, `PlatformPermissionGate`, console-ui parts,
  `SegmentedControl`, `RailTip`, `authFetch`, `useAuth().accountId`, `KhagaIcon character="support"`): all exist.
- Files P2 changes that P1 also touched (`sidebar.tsx`, `dashboard-shell.tsx`, `console-shell.tsx`, `(platform)/layout.tsx`,
  `khaga-icon.tsx`, `platform/db.ts`, `types/platform.ts`, `rate-limit.ts`) are byte-identical on main and at ae823cbc,
  so the P2 hunks apply as they are. Only `cross-tenant.routes.integration.test.ts` moved on main (P1 pins etc.).
- `git diff origin/V1_UI_Change_P2 origin/V1_UI_Change_P3` changes none of the P2 paths: no P3 content is in P2,
  and P3 changes nothing P2 adds.
- Not run: no build, no tests, no database. "Breaks" below means found by reading.

## Headline

1. **P2 is one feature: Khaga Support.** A member asks Khaga AI from the sidebar; Khaga answers only from the product
   help articles on the platform's AI key; "Talk to a person" hands the thread to platform staff, who answer from a new
   console page, Platform → Support inbox.
2. **It is the first P2/P1 piece with real backend:** one additive migration (2 tables, FORCE RLS, 5 platform definers),
   7 new API routes (5 member, 2 console), 4 rate-limit buckets, 3 platform error codes.
3. **The owner's launcher rule is already the P2 tip's design.** f016c346 opens Support from a sidebar row below Settings;
   the floating launcher and the 3D sun from the two earlier commits are gone at the tip. Nothing of them is taken.
4. **No P2 code stores pins, Away or contact columns.** The only browser storage P2 adds is unsent page notes
   (`annotation-meta.ts`, key `bodhinox:khaga-support:{account}:{user}`): decision Q4.
5. **Must fix while building:** migration timestamp (20270117000000 is older than main's 20270121000000), stale
   `help-articles.json` (main's `docs/user-guide.md` differs from P2's, and `help.test.ts` compares them), and page notes
   that can copy customer names into support messages (R3).

## Not taken

| P2 file / hunk | Why |
|---|---|
| `src/components/support/khaga-sun-3d.tsx` (added 9bee8214, deleted 9157e3e5) | Owner: no 3D sun. Not on the P2 tip either |
| 9157e3e5 round floating launcher (bottom-right button, compact panel above it) | Owner: no floating launcher. Replaced by the sidebar row at the tip |
| `src/app/studio.css` −61 lines (the `.khaga-orb*` launcher keyframes) | Main never had the block (no `khaga-orb` in `src/`): nothing to delete |
| `docs/v1-ui/HANDOFF.md`, `docs/v1-ui/SYSTEM_A_GUIDE.md` hunks | Reference-branch runbook, not on main; this report replaces them |

Taken with a change: the `khaga-icon.tsx` comment hunk ("shared by KhagaIcon and the 3D launcher sun" → "used by
KhagaIcon") goes in with P2.2, since the 3D sun does not exist.

## What P2 contains

### Member side (any role, including viewer)

- **Support row** (`src/components/support/support-button.tsx`, `SupportLauncher`) as an `<li>` after Settings in
  `src/components/layout/sidebar.tsx`: Khaga icon with headset + "Support"; icon with tooltip in the collapsed rail; same
  row in the phone drawer (drawer closes first). Red badge = unseen replies, blue = unsent page notes.
- **Panel** (`src/components/support/khaga-support.tsx`, 946 lines), mounted once in
  `src/app/(dashboard)/dashboard-shell.tsx`: opens beside the sidebar level with the row, 360 px wide, at most 520 px
  tall (Home only as tall as its content); full screen on phones. Tabs Home / Messages; thread view; article view.
  Polls every 8 s while open and visible; unread count fetched on load and on each route change.
- **Ask a question:** Khaga answers before the request returns (`src/lib/support/khaga.ts`): keyword search over
  `src/lib/support/help-articles.json` (built from `docs/user-guide.md`, `docs/agent-knowledge-base.md`,
  `docs/quick-reply-actions.md`, `docs/whatsapp-connection-troubleshooting.md` by `scripts/build-help-articles.ts`);
  no match → fixed "not in the help" reply with no model call; else the platform chat runtime
  (`platformAiRuntime('chat')`, keyMode `managed`), member text redacted, URLs stripped, `[[NO_ANSWER]]` honoured,
  25 s timeout, failure → fixed "unavailable" reply with the matching articles. Workspace AI key, credits and budget
  are never used. Nothing logged.
- **Search for help** and article reader (`GET /api/support/help`), no database read.
- **Talk to a person** (hand-off), **Mark resolved**, writing to a resolved thread reopens it.
- **Annotate this page:** picker over the page, numbered notes pinned to elements, kept in localStorage until attached
  to a message (max 30); "Copy report".
- Owners/admins also see teammates' threads, read only ("A teammate started this conversation").

### Platform console (staff with the `support` permission)

- **Support inbox** `src/app/(platform)/platform/support-inbox/page.tsx`: filters Waiting / Open / Resolved / All,
  keyset paging 50, waiting badge, thread with Khaga answers and page notes, reply, Mark resolved / Reopen.
- Nav entry `supportInbox` in `console-shell.tsx` (`MessagesSquare` icon) and `(platform)/layout.tsx` (permission `support`).

## Modules

Sizes are lines added on the P2 branch (locales: per file × 4 languages).

### P2.1 Khaga Support backend → `feat/v1-p2-khaga-support-backend` (~2,240 lines)

| Area | Files | New / changed | Notes |
|---|---|---|---|
| Migration | `prisma/migrations/<new ts>_khaga_support/migration.sql` (P2: `20270117000000_khaga_support`, 204) | new | **Re-create with a timestamp after `20270121000000`** (e.g. `20270122000000_khaga_support`); content unchanged otherwise |
| Schema | `prisma/schema.prisma` (+38: `support_conversations`, `support_messages`) | changed | append at end |
| Member logic | `src/lib/support/support.ts` (288), `support-input.ts` (113), `routes.ts` (34), `khaga.ts` (107), `help.ts` (78), `help-parse.ts` (116) | new | |
| Help data | `src/lib/support/help-articles.json` (380), `scripts/build-help-articles.ts` (16) | new | **Regenerate the JSON from main's docs** (R2) |
| Member API | `src/app/api/support/conversations/route.ts` (GET, POST), `conversations/[id]/route.ts` (GET, PATCH), `conversations/[id]/messages/route.ts` (POST), `help/route.ts` (GET), `unread/route.ts` (GET) | new | see security review |
| Console API | `src/app/api/platform/support-inbox/route.ts` (GET), `support-inbox/[id]/route.ts` (GET, POST, PATCH), `src/lib/platform/support-inbox.ts` (100) | new | |
| Hunks | `src/lib/rate-limit.ts` (+8: `supportRead` 120/min, `supportWrite` 30/min, `khagaUser` 30/h, `khagaAccount` 150/h), `src/lib/platform/db.ts` (+3 codes → 404/400/400), `src/types/platform.ts` (+3 codes) | changed | |
| Tests | `src/lib/support/help.test.ts` (101), `khaga.test.ts` (122), `support-input.test.ts` (80), `support.integration.test.ts` (204); `src/app/api/cross-tenant.routes.integration.test.ts` (+13: 3 id-route cases, list route, `support_*` tables, positive control) | new / changed | cross-tenant file differs on main: take by hunk |
| Docs | `docs/architecture/bodhinox-functionality.md` (+1 inventory row), `docs/deployment/railway.md` (+6 runbook section) | changed | P2.2/P2.3 behaviour lines can land here or with them |

### P2.2 Member messenger UI → `feat/v1-p2-khaga-support-ui` (~1,620 lines)

| Area | Files | New / changed | Notes |
|---|---|---|---|
| Panel | `src/components/support/khaga-support.tsx` (946), `support-api.ts` (43), `support-store.ts` (36) | new | `support-api.ts` imports server modules as types only |
| Launcher | `src/components/support/support-button.tsx` (53) | new | test ids `khaga-launcher`, `khaga-unread`, `khaga-panel` |
| Page notes | `src/components/support/annotation-meta.ts` (123), `annotation-meta.test.ts` (69) | new | fix R3 here |
| Hunks | `src/app/(dashboard)/dashboard-shell.tsx` (+3, `<KhagaSupport />`), `src/components/layout/sidebar.tsx` (+5, Support `<li>` after Settings), `src/components/agents/khaga-icon.tsx` (comment) | changed | apply cleanly on main |
| Locales | `messages/{en,es,ko,pt}.json` top-level `KhagaSupport` namespace (85 each) | changed | apply Q2 renames |

### P2.3 Console Support inbox → `feat/v1-p2-support-inbox-console` (~560 lines)

| Area | Files | New / changed | Notes |
|---|---|---|---|
| Page | `src/app/(platform)/platform/support-inbox/page.tsx` (238) | new | uses `platformApi` (MFA step-up retry) |
| Nav | `src/app/(platform)/_components/console-shell.tsx` (+9: `supportInbox` key, href, icon), `src/app/(platform)/layout.tsx` (+1: `['supportInbox','support']`) | changed | |
| Locales | `messages/*.json`: `Platform.nav.supportInbox` (1) and `Platform.supportInbox` block (56) | changed | |
| E2E | `e2e/khaga-support.spec.ts` (85): member asks → hand-off → staff reply/resolve in console → member sees unread | new | spans P2.2 and P2.3: lands with whichever of them merges second |

## Backend, API and security review (CLAUDE.md rules)

| Route | Who | Checks on P2 | Verdict |
|---|---|---|---|
| `GET /api/support/conversations` | any member | `requireSession` (live session + membership), read limit; `withTenant`; RLS: own threads, admin+ all of the workspace | ok |
| `POST /api/support/conversations` | any member | session + `assertMutation` (Origin + CSRF), write limit; Khaga limits per member and per workspace | ok; retry race R4 |
| `GET/PATCH /api/support/conversations/[id]` | any member / author | as above; uuid check; teammate thread → `not_author` 403 on writes, other tenant 404 | ok |
| `POST /api/support/conversations/[id]/messages` | author | as above; `FOR UPDATE` on the thread; `ON CONFLICT (conversation_id, client_ref) DO NOTHING` | ok |
| `GET /api/support/help` | any member | session + read limit; static JSON; `q` 1..200 chars, `id` ≤ 200 | ok (`q` is in the URL: Q8) |
| `GET /api/support/unread` | any member | session + read limit | ok |
| `GET /api/platform/support-inbox` | staff `support` | `requirePlatformAdmin`; filter whitelist; date parse | ok |
| `GET/POST/PATCH /api/platform/support-inbox/[id]` | staff `support` | writes `mutation: true` (MFA-recent + CSRF); staff email from the session, not the body | ok; reads not audited (Q6) |

Database (`<ts>_khaga_support`):
- Both tables: `account_id` default from `app.account_id`, FORCE RLS, `tenant_read` = own thread or `app_write_allowed('admin')`;
  inserts/updates only by the thread's author (`user_id = app_user_id()`), column-level grants to `bodhinox_app`
  (no `staff_email`, `staff_seen_at` grants), composite FK `(account_id, conversation_id)`. `rls-sweep.integration.test.ts`
  covers them with no allowlist change.
- Staff never get table grants: five `SECURITY DEFINER` functions `crm_platform_support_inbox/_waiting/_thread/_reply/_set_status`,
  EXECUTE for `bodhinox_platform` only, `search_path` pinned. Replies and status changes call main's
  `crm_platform_audit(email, action, account, ref, reason, detail)` (7th arg `p_ip_hash` defaults to NULL), writing
  `platform_audit_log` and the workspace `audit_logs` with the character count, never the text.
- `staff_email` is never returned to members (`support.ts` selects without it). Errors logged by name only.
- Khaga is not a background task: the member message commits first, Khaga answers inside the same request, and the
  answer is skipped if the thread was handed off meanwhile. Nothing is sent outside Bodhinox, so no outbound intent is needed (see R5).

## Dependencies and module order

| # | Branch | Needs | Parallel with | Shared files |
|---|---|---|---|---|
| 1 | `feat/v1-p2-khaga-support-backend` | main | — | `cross-tenant.routes.integration.test.ts` (also in open PR #94), `rate-limit.ts`, `platform/db.ts`, `types/platform.ts`, `schema.prisma`, docs |
| 2 | `feat/v1-p2-khaga-support-ui` | #1 (`support-input`, `support` types, routes) | #3 | `messages/*.json` only (`KhagaSupport` top-level block) |
| 3 | `feat/v1-p2-support-inbox-console` | #1 (`platform/support-inbox` types, routes) | #2 | `messages/*.json` only (`Platform` block, far from #2's hunk) |

#2 and #3 touch disjoint source files; both add to the four locale files at different places, so the second to merge
re-merges origin/main (expected to merge cleanly). `e2e/khaga-support.spec.ts` goes in the second of #2/#3.
P3 is not touched by any of this; P3's own work later re-merges `messages/*.json` and `sidebar.tsx` stays as P2 leaves it.

## Decisions made (owner rules for P2)

- **Support opens from a "Support" row in the sidebar below Settings** ("Khaga Support" is the panel title). No floating
  launcher and no 3D sun: `khaga-sun-3d.tsx`, the 9157e3e5 launcher and the `studio.css` launcher block are not taken.
- **AI labels read "Khaga AI"** (renames per Q2).
- **Keep main's `Settings.aiConfig.behaviour` key.** P2 does not touch it (no `-` lines in the locale diffs); keep it so.
- **Pins, Away and contact columns stay server-backed** as on main. P2 has no code for them, so nothing to rewire.
- **Migration** re-created with a timestamp later than main's newest (`20270121000000`); content as P2.
- **P3 holds stay:** P2 adds no `/automation/basic`, `/automation/sequences`, `?new=1` or Rules-into-Flows content.

## Open decisions for the owner

1. **PR split.** Three PRs as above (backend, member UI, console UI), or one `feat/v1-p2-khaga-support` (~4,400 lines)?
   *Recommended: three; the backend PR carries all the security review.*
2. **"Khaga AI" wording.** P2 strings say "Khaga" alone: `KhagaSupport.author.khaga`, `status.withKhaga`, `thinking`,
   `placeholderKhaga`, `intro` ("Hi, I am Khaga"), console `Platform.supportInbox.author.khaga`, `status.bot` ("With Khaga"),
   `notice.*` ("Khaga: …"). *Recommended: every label naming the assistant becomes "Khaga AI" (e.g. "Ask Khaga AI a
   question…", "With Khaga AI", "Hi, I am Khaga AI"); the product names "Khaga Support" and "Support" stay.*
3. **Owners/admins read teammates' support threads** (read only, notes included). *Recommended: keep (matches workspace
   admin visibility elsewhere); the panel already labels them as a teammate's.*
4. **Unsent page notes in localStorage** (per account + member, max 30, cleared when sent). *Recommended: keep local —
   they are drafts, not shared state — but clear the key on sign-out.*
5. **Khaga spend visibility.** Khaga's platform-key calls write no AI usage row, so Platform → AI usage does not show
   them; writing a row under the workspace with key source "platform" would count against its credits.
   *Recommended: ship without usage rows (rate limits bound spend) and add "Khaga Support usage on the platform"
   to `docs/backlog/ai-follow-ups-2026-12-06.md`.*
6. **Audit staff reads.** Opening a thread in the console marks it seen but writes no audit row (replies and status do).
   *Recommended: add `support.viewed` via `crm_platform_audit` in `crm_platform_support_thread` (cheap, matches the
   support-grant model of auditing tenant access).*
7. **Notify staff of waiting threads.** P2 only shows a console badge; members are not emailed either.
   *Recommended: keep as P2 for now; revisit after a week of use.*
8. **Help search text in the URL** (`GET /api/support/help?q=`). *Recommended: keep GET, as main's `/api/search?q=`
   does; the text is a question about the product, and the route logs nothing.*

## Risks found by reading

- **R1 Migration timestamp.** `20270117000000` sorts before main's `20270118000000…20270121000000`; Prisma would apply it
  out of order on fresh databases and flag drift on deployed ones. Re-create with a later timestamp.
- **R2 Stale help articles.** `help.test.ts` asserts `help-articles.json` equals a fresh build from the four docs;
  `docs/user-guide.md` on main differs from P2's. Run `npx tsx scripts/build-help-articles.ts` in P2.1. Every later PR
  editing those four docs must rerun it (add a line to `CLAUDE.md`/runbook).
- **R3 Customer content in page notes.** `describeElement` (`annotation-meta.ts`) names an element by `aria-label`,
  `title` or the `textContent` of buttons/links/role=button. Inbox rows, contact rows and thread headers are links or
  buttons whose text is a contact name or message preview, so a note on them copies customer data into
  `support_messages.annotations`, readable by platform staff. Fix in P2.2: use only `aria-label`/`title`/headings and
  a role, never row text inside lists/tables/the inbox; unit test with an inbox row.
- **R4 First-send retry race.** `startSupportConversation` checks `client_ref` then inserts; two concurrent first sends
  with the same `clientRef` create two threads (the unique index is per conversation). Take
  `pg_advisory_xact_lock(hashtext(user_id || client_ref))` before the check; integration test with two parallel calls.
- **R5 Request held for Khaga.** The POST waits up to 25 s for the model. If the process dies after the member's
  message commits, the thread stays "with Khaga" with no answer and no retry; the member can still press "Talk to a
  person". Accept, and cover by a test that hand-off works from that state. Check Railway's request timeout > 30 s.
- **R6 Overlap with open PR #94** (`fix/db-tests-run-in-ci`) on `cross-tenant.routes.integration.test.ts`: merge
  origin/main before merging P2.1.
- **R7 Polling load.** 8 s polling while the panel is open plus an unread call on every route change share the 120/min
  read bucket per member across tabs; a 429 only leaves the badge stale (handled silently).
- **R8 E2E depends on the AI stub.** `e2e/khaga-support.spec.ts` waits 30 s for any Khaga message; without a platform
  chat key it gets the "unavailable"/"no answer" reply, which still passes. Keep it that way in CI.
- **R9 Sidebar and console nav tests.** `src/components/layout/sidebar.test.tsx` and any console nav assertions need the
  new Support row / `supportInbox` entry.

## Tests needed

P2.1 backend (ships with P2: `help.test.ts`, `khaga.test.ts`, `support-input.test.ts`, `support.integration.test.ts`,
cross-tenant rows). Add:
- Concurrent first send with one `clientRef` → one thread (R4).
- Viewer can start, write and hand off their own thread; admin reads a teammate's but PATCH/POST is 403 `not_author`.
- Member never sees `staff_email`; console thread shows it.
- Console routes: `billing` role 403, `support` 200; POST/PATCH without recent MFA → step-up; without CSRF → 403.
- Audit rows for reply/resolve (and view, if Q6) carry no message text.
- `khagaTurn` writes nothing after hand-off; rate-limited member gets "unavailable" with articles, no model call.
- Workspace deletion cascades both tables; `rls-sweep` passes unchanged.
- `help-articles.json` up to date (existing test) after regeneration.

P2.2 member UI:
- `annotation-meta.test.ts` (ships) + R3 case: a note on an inbox row/contact row carries no contact name or preview.
- `SupportLauncher` render: badge counts (unread red over notes blue), `aria-expanded`, collapsed rail tooltip.
- `sidebar.test.tsx`: Support row after Settings; drawer closes on open.
- Locale completeness for `KhagaSupport` in all four languages; "Khaga AI" labels per Q2.

P2.3 console:
- Support inbox render: filters, empty state, paging (`nextBefore`), resolve/reopen buttons by permission.
- `e2e/khaga-support.spec.ts` end to end (with the second of #2/#3).

Every PR: `npm run typecheck`, `npm run lint`, `npm run test:all:local`, `npm run build`; `graphify update .`.

## Progress

| Phase | Module | Branch | PR | Migration | Tests | Merged |
|---|---|---|---|---|---|---|
| P2 | Gap report | docs/v1-p2-gap-report | (this PR) | – | – | |
| P2 | Khaga Support backend | feat/v1-p2-khaga-support-backend | | khaga_support | | |
| P2 | Member messenger UI | feat/v1-p2-khaga-support-ui | | – | | |
| P2 | Console Support inbox | feat/v1-p2-support-inbox-console | | – | | |
