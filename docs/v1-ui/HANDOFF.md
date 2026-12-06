# V1 UI change: handoff from System B (UI) to System A (backend + main)

These three branches are **reference snapshots, never merged as they are**. System B built the UI;
System A lands each module in `main` with its backend, migrations and tests.

| Branch | Parent | Adds | Lands in main as |
|---|---|---|---|
| `V1_UI_Change_P1` | `origin/main` (fc82896c) | Shell, Inbox, Contacts, Home, Campaigns/Templates, Ads, Settings, AI pages, UI kit, demo data, delivery times | Module PRs (Inbox first) |
| `V1_UI_Change_P2` | P1 | Khaga Support messenger and the console Support inbox (UI **and** its backend) | One Khaga PR |
| `V1_UI_Change_P3` | P2 | Automation section and flow builder (ManyChat style), frontend only | Automation PRs |

Each branch is **one commit** on its parent, so `git diff V1_UI_Change_P1 V1_UI_Change_P2` shows exactly
what P2 adds. The full 113-commit history stays on System B in `ui/overhaul-shell-cleanup`.

## Rules for System A (from CLAUDE.md and docs/two-system-workflow.md section 10)

1. Always start from a fresh `origin/main`: `git fetch origin` then `git switch -c <branch> origin/main`.
2. One module per branch and PR. Check open PRs for overlapping files before editing.
3. Never merge a `V1_UI_Change_*` branch into main and never push to main or force-push.
4. Migrations are additive, with a timestamp **later than main's newest** at the time you create them.
   Re-date any migration that comes from these branches (see "Migrations" below).
5. Do not copy shared files whole (`messages/*.json`, `src/types/index.ts`, `prisma/schema.prisma`,
   `src/components/ui/*`, `src/components/layout/*`). Main may have moved on: copy only the hunks you need
   (`git diff origin/main origin/V1_UI_Change_P1 -- <file>`, then apply by hand or `git checkout -p`).
6. Module-only files (for example `src/components/inbox/*`) can be taken whole:
   `git checkout origin/V1_UI_Change_P1 -- src/components/inbox/<file>`.
7. Before each PR: `npm run typecheck`, `npm run lint`, `npm run test:all:local`, `npm run build`;
   update `docs/architecture/bodhinox-functionality.md` and `docs/deployment/railway.md`.

## Per-module order on System A

For each module: **(a) backend PR** that keeps the old UI working, merge; **(b) UI PR** that brings that
module's files from the branch, wires them to the real API, fixes its tests, merge.

1. **Shell and UI kit** (P1): layout, header, sidebar, account menu, tooltips, scrollbars, `studio.css`.
   No backend. Fix `sections.test.ts`, `sidebar.test.tsx`, `header.test.tsx`, `page-search-navigation.test.ts`.
2. **Inbox** (P1): see the backend list below.
3. **Contacts, Home, Campaigns/Templates, Ads, Settings, AI pages** (P1): mostly UI over existing APIs.
4. **Khaga Support** (P2): backend is already written here; review it as a normal feature PR.
5. **Automation / Flows** (P3): see the backend list below.

## Backend and data the UI needs

### P1: Inbox
| UI | Needs | State |
|---|---|---|
| Message info card (sent, delivered, read) | `messages.sent_at/delivered_at/read_at` + ingest writes them | Built here: migration `20270110000000_message_delivery_times`, `src/lib/whatsapp/ingest.ts`. **Re-date the migration.** |
| Pin chats (Pin to top) | Stored per browser in `localStorage` (`pinned-chats.ts`) | Decide: keep local, or a per-user `conversation_pins` table + API |
| Away switch | Stored per browser (`src/lib/presence-manual.ts`) | Decide: keep local, or save manual presence on the member |
| Account filter, folder rail state | `localStorage` | UI only |
| Labels and tags created/deleted from the rail | Existing tag/label APIs | Check permissions (role) on delete |
| Lead stage picker in the contact panel | Existing deals/pipeline APIs | Check |
| AI chip, "stepped in" line, 24-hour window chips | Existing conversation/AI state | Check |

### P1: Contacts
| UI | Needs |
|---|---|
| Lists and Tags tabs (`/contacts/lists`, `/contacts/tags`) | Check list/tag APIs cover counts and bulk actions |

### P2: Khaga Support
Built end to end here: tables `support_conversations`, `support_messages` (FORCE RLS), migration
`20270117000000_khaga_support` (**re-date**), `/api/support/*`, `/api/platform/support-inbox/*`,
`src/lib/support/*`, rate limits `supportRead/supportWrite/khagaUser/khagaAccount`, console nav, help
articles (`scripts/build-help-articles.ts`), tenancy rows in `cross-tenant.routes.integration.test.ts`,
e2e `khaga-support.spec.ts`. The deploy notes are in `docs/deployment/railway.md` on P2.

### P3: Automation / Flows (frontend only so far)
| UI | Needs (backend phase) |
|---|---|
| Tabs My Automations / Basic / Keywords / Sequences / Rules (`/automation/*`) | Pages exist; keyword clash list reads flows + rules |
| Sequences columns: open rate, CTR | Sequence stats API to return `open_rate`, `ctr` |
| Copy to Instagram/WhatsApp | Duplicate route keeps `extra_triggers` and converts the channel (today it copies the trigger and steps unchanged) |
| WhatsApp default-reply ready-made | Template create must accept a trigger override |
| End step (B1), WhatsApp logic-step proof (B2), more WhatsApp triggers (B3), Data Collection (B4), AI step / Start with AI chat (B5), metrics drill-down (B6) | Engine + API work, with tests |
| Rules | See "Rules plan" below: hide by default now, add tag removed / field changed / chat assigned / date-field triggers to flows, then a Convert-to-flow button |

## Migrations in these branches

| Migration | Branch | Action on System A |
|---|---|---|
| `20270110000000_message_delivery_times` | P1 | Create again with a timestamp later than main's newest; same SQL |
| `20270117000000_khaga_support` | P2 | Same |

## Tests known to break (found by reading, not run)

- Automation: add-step accordion (`data-open`, `openGroup`), New Automation footer AI button, sentence-case
  trigger names ("Keyword match"), preview `{{contact.name}}` now shows sample values, flow-list columns,
  `canvas-extras.test.ts`, e2e `flows.spec.ts`, `automation-list.spec.ts`, `flow-versions.spec.ts`.
- Shell: `sections.test.ts`, `page-search-navigation.test.ts`, `sidebar.test.tsx`, `header.test.tsx`.
- Inbox: e2e `inbox-layout.spec.ts`, `inbox-premium.spec.ts`.

## Rules plan (summary)

Flows already cover every rule action and most triggers. Rule-only triggers: tag removed, field changed,
chat assigned, every message, time based. ManyChat hides Rules by default and offers the same events as
flow triggers; AiSensy has no Rules builder. Plan: (1) hide Rules for workspaces with none, (2) add the
missing triggers to flows with bulk-action protection and a date-field trigger, and make event flows run
alongside an active chat run, (3) a Convert-to-flow button (draft, check, switch, undo), (4) retire Rules
with notice. The engine in `src/lib/automations` stays: flows, events, tags and deals use it.
