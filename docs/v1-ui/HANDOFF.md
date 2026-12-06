# V1 UI change: handoff from System B (UI) to System A (backend + main)

> **How to work:** follow `docs/v1-ui/SYSTEM_A_GUIDE.md` (phase by phase: read the UI, gap report, then DB + backend + tests + UI per module).
> This file is reference data only: what each branch holds, the backend each screen needs, migrations and known broken tests.

These three branches are **reference snapshots, never merged as they are**.

| Branch | Parent | Adds | Lands in main as |
|---|---|---|---|
| `V1_UI_Change_P1` | `origin/main` (fc82896c) | Shell, Inbox, Contacts, Home, Campaigns/Templates, Ads, Settings, AI pages, UI kit, demo data, delivery times | Module PRs (Inbox first) |
| `V1_UI_Change_P2` | P1 | Khaga Support messenger and the console Support inbox (UI **and** its backend) | One Khaga PR |
| `V1_UI_Change_P3` | P2 | Automation section and flow builder (ManyChat style), frontend only | Automation PRs |

Each branch builds on the one before it, so `git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2` shows exactly
what P2 adds. The full 113-commit history stays on System B in `ui/overhaul-shell-cleanup`.

## Workflow

See `docs/v1-ui/SYSTEM_A_GUIDE.md`. It replaces the workflow notes that used to be here.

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
Updated after the first push: members open it from **Support** in the sidebar, just below Settings (small Khaga icon;
also in the collapsed rail and phone drawer); the panel opens beside the sidebar and Home does not scroll. No floating
launcher; the 3D sun is removed. Details: SYSTEM_A_GUIDE §5.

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
