# V1 UI change: handoff from System B (UI) to System A (backend + main)

> **How to work:** follow `docs/v1-ui/SYSTEM_A_GUIDE.md` (phase by phase: read the UI, gap report, then DB + backend + tests + UI per module).
> This file is reference data only: what each branch holds, the backend each screen needs, migrations and known broken tests.

These four branches are **reference snapshots, never merged as they are**.

| Branch | Parent | Adds | Lands in main as |
|---|---|---|---|
| `V1_UI_Change_P1` | `origin/main` (fc82896c) | Shell, Inbox, Contacts, Home, Campaigns/Templates, Ads, Settings, AI pages, UI kit, demo data, delivery times | Module PRs (Inbox first) |
| `V1_UI_Change_P2` | P1 | Khaga Support messenger and the console Support inbox (UI **and** its backend) | One Khaga PR |
| `V1_UI_Change_P4` | P3 and main (`f7902dc80`) | The whole app redesigned, Khaga Ads Manager, Settings, Analytics, and the store builder with its server work. **Read `P4-HANDOFF.md`** | Module PRs |
| `V1_UI_Change_P3` | P2 | Automation section and flow builder (ManyChat style), Instagram Guided setup, a Khaga Support launcher follow-up; frontend only | Automation PRs |

Each branch builds on the one before it, so `git diff origin/V1_UI_Change_P1 origin/V1_UI_Change_P2` shows exactly
what P2 adds. The full commit history stays on System B in `ui/overhaul-shell-cleanup`.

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

### P3 update (2026-12-07): second P3 snapshot

P3 got a second snapshot commit on top of `b70ab511`. `git diff b70ab511 origin/V1_UI_Change_P3` shows only this
update. A third snapshot followed: System B's `ui/overhaul-shell-cleanup` at `11d9e414`, which adds the Guided setup follow-up below, plus these two docs. No migration.

| Area | What changed (UI) | Backend it needs |
|---|---|---|
| Automation lists | Inbox-style shell; list / grid switch on My Automations, Sequences and Rules; Basic as cards; Keywords with a Clashes rail; run logs in plain words | Same as the P3 table above |
| New automation window | Start screen with three ways in (Describe it on WhatsApp, Guided setup on Instagram, Use a template, Start from scratch) and a Popular row of 8; Use a template gallery redesign (`NEW_AUTOMATION_REDESIGN.md`) | None |
| Build a flow with Khaga | Khaga on top, one prompt card with Generate inside, Ctrl/⌘+Enter, idea chips (`AiFlowGenerator.ideas.*`, `ideasLabel`); `GOAL_MAX` exported from `ai-generate-dialog.tsx` | Instagram: see `KHAGA_AI_INSTAGRAM_HANDOVER.md` (the generator has no channel yet, so the card stays WhatsApp only) |
| Rule builder | Grouped trigger picker; the + between steps opens the flow editor's step picker (search, a Send a message tile, coloured tile groups; `Automations.builder.stepSearch`, `stepNoResults`, `messageTile`) | None |
| Flow builder | Left-to-right canvas, glass toolbar, calm cards, ports, Simple builder, Preview and Dry run inside the phone, editor header on one status line | None, except Date answer below |
| Date answer | Ask question › Answer: Date settings | Engine, validation, calendar: `DATE_ANSWER_SYSTEM_A_HANDOVER.md` |
| Booking templates | Ask the day with Today / Tomorrow / Other date buttons (`src/lib/flows/templates.ts`) | Template data only; check the template tests |
| Instagram Guided setup | No separate Quick automations page: guided setups open as a side sheet over My Automations (`/automation?wizard=…`, `?edit=<flow id>`). `src/components/instagram/guided-setup-sheet.tsx`, `src/lib/instagram/wizard-form.ts`; `instagram/quick-automations/page.tsx` now only redirects old links. Post / Comments / DM preview tabs sit in the sheet's top bar on wide screens, and the phone fills the side | None: it still creates ordinary draft flows through the existing APIs |
| Guided setup follow-up (built end to end, commit `f2678488`, merged in the third P3 snapshot) | Auto-DM links from comments can send one reminder 1, 3, 6, 12 or 22 hours after the link, only if no link on the card was opened. The form is now a timeline of steps, each with an icon and a summary | **Built here, port with its tests:** `ask_follow_up`, `follow_up_text` and `follow_up_hours` on `POST /api/instagram/wizards` (strict; when off, the graph is the same as before). `src/lib/instagram/wizards.ts` builds a tracked card, `smart_delay`, a `link_click` condition and `send_message`; `wizard-form.ts` reads it back. Tests: `wizards.test.ts`, `wizard-form.test.ts`. Feature inventory row in `docs/architecture/bodhinox-functionality.md` |
| Khaga Support launcher | **Supersedes P2's "no floating launcher".** The Support sidebar row stays. Opening it sends the 3D Khaga (`khaga-sun-3d.tsx`) flying from the row to the bottom-right corner (`khaga-flight.ts`, Web Animations), and the panel pops out above him. He reacts to the pointer (`khaga-reactions.ts`), arrives in a random mood (happy, angry, funny, lovely, shining) and changes mood on each click; right-click closes Support. He is portaled to `body`, decorative and `aria`-labelled, and simply appears for reduced motion. CSS `khaga-*` rules are in `studio.css`; locale `KhagaSupport.mood.*` | None: UI only |
| Shared UI kit (P1 areas) | New `ui/choice-list.tsx` (grouped choice list with drawn radio rings, used by Guided setup, Store › Who can see the shop, Ads › New audience and Create ad goal); one handset in `ui/phone-frame.tsx` for every preview; small changes in `select`, `option-select`, `switch`, `gated-button`; `layout/header-slot.tsx` puts the builder's bar in the app header; page search tweaks | None |

Tests this update is known to break (found by reading; System B runs no tests):
- The rule builder's add-step menu is now a popover of `data-step-type` tiles, not menu items.
- The AI view's goal box has no visible "Goal" label (it uses `aria-label`), and Generate sits inside the card.
- The Guided setup's preview tabs moved out of the `<aside>`.
- The 3D Khaga is back (test id `khaga-robot`), and P2's e2e expectations of "no floating launcher" no longer hold.
- e2e specs already edited on this branch: `flows`, `flow-versions`, `flow-basic-builder`, `flow-builder-canvas`, `flow-message-composer`, `ads`.
- Unit tests already edited: `page-search-navigation.test.ts`, `src/lib/flows/validate.test.ts`.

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
