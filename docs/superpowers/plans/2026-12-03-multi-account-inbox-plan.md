# Multi-account inbox and screens (WhatsApp numbers and Instagram accounts)

Date: 2026-12-03. Design: Fable 5.2. Build: Opus 5.5.

## Goal

A workspace with several WhatsApp numbers and several Instagram accounts can always see which number or account a chat, flow or contact belongs to, filter by it, and choose which one sends. A workspace with one number and one account sees no change on screen.

## What exists (do not rebuild)

- Data: `conversations.whatsapp_config_id`, `conversations.instagram_account_id`, `whatsapp_config.is_default`, `flows.whatsapp_config_id`, `trigger_config.instagram_account_id`.
- WhatsApp inbox filter, server-side: `numberId` in `listQuery` (`src/components/inbox/conversation-list.tsx`), `?number=` (`src/lib/inbox/inbox-filters.ts`), SQL in `src/lib/inbox/conversation-list.ts`. Badge: `ConversationNumberBadge` (`src/components/settings/numbers/conversation-number.tsx`).
- Instagram accounts are already loaded in `inbox-view.tsx` (`/api/instagram/status`), used only for banners.
- `NumberSelect` / `pickableNumbers` (`src/components/settings/numbers/number-select.tsx`).
- Plan limits `whatsapp_numbers`, `instagram_accounts` (`src/lib/billing`).

## Rules for every part

- Show multi-account UI only when the workspace has 2 or more of that kind (numbers or accounts). Disconnected ones that still have listed chats stay reachable, as the number filter does today.
- Every query stays inside `withTenant`; a filter id from the browser is validated as a UUID and matched with `account_id`. An id from another workspace returns nothing, never an error that reveals it.
- No migration unless a part says so. No change to send paths except B.
- All strings in `messages/en.json`, `es.json`, `ko.json`, `pt.json`.
- Apple-style, quiet UI: reuse the existing chip, badge, Select and dropdown components and their classes. No new colours.

## Batch 1 (this change)

### A. Inbox: Instagram account filter and badge

1. Shared hook `useInstagramAccounts` in `src/components/instagram/use-instagram-accounts.ts`: one fetch of `/api/instagram/status` per mount, returns `{ id, username, status }[]` including disconnected. Move the copy in `ig-post-picker.tsx` to it (keep its "connected only" behaviour through an option).
2. Filter: `instagramAccountId` beside `numberId` in `conversation-list.tsx`; `?ig_account=<uuid|none>` in `inbox-filters.ts`; SQL `c.instagram_account_id = …` (or `IS NULL` for `none`) beside the number clause. Shown when scope is `instagram` or `all` and there are 2+ accounts. A stale id falls back to all, as the number filter does.
3. Scope `all`: both filters can show. Choosing a number hides Instagram chats (and the reverse) because the SQL already narrows; add no extra logic.
4. Badge: `ConversationAccountBadge` (same file family as the number badge, `src/components/instagram/conversation-account.tsx`): `@username`, on list rows and the thread header for Instagram chats, 2+ accounts only.
5. Saved views: add `instagramAccountId` to the saved filter shape (`saved-filters.ts`, store, parse). Old saved views without it read as "all".
6. Inbox search (`search/inbox-search.tsx`): an Instagram account option beside the number one, same rules.

### B. New message: choose the WhatsApp number

`new-message-dialog.tsx`: with 2+ numbers show `NumberSelect` ("Send from"), default = the default number. `findConversation` looks for the contact's conversation on that number first. The template send passes `whatsapp_config_id`. Server: confirm `api/whatsapp/send` (or the route the dialog uses) already validates `whatsapp_config_id` against the workspace; if it does not, add that check and a test. Instagram stays "customer must start".

### C. Remember the filter

Per user, per scope, in localStorage: key `wacrm:inbox:account-filter:<scope>` holding `{ numberId, instagramAccountId }`. Read on mount, validated against the loaded lists, written on change. Same try/catch pattern as `wacrm:inbox:contact-panel-open`.

### D. Flow list shows its number or account

`flow-list.tsx` rows: a small muted label, `@username` or the number's name, when the flow is tied to one (`whatsapp_config_id`, or the primary trigger's `instagram_account_id`) and the workspace has 2+ of that kind. Nothing for "all".

### E. Contacts show where each conversation is

`contact-profile.tsx` conversation list and `contact-sidebar.tsx`: the same two badges beside the channel name. The profile's "open WhatsApp chat" jump (`contact-profile.tsx:382`) picks the most recent WhatsApp conversation instead of the first.

### F. Settings show usage against the plan

`numbers-list.tsx` and `instagram-card.tsx`: one muted line "2 of 3 numbers used" / "2 of 5 accounts used" from the existing usage and limits API. No line when the limit is unlimited.

## Batch 2 (next change, not now)

- Instagram Home and Insights: an account filter (`?account=` on `/api/instagram/home` and `/api/analytics/instagram`).
- Templates: number picker in `TemplateManager` (API already accepts `whatsapp_config_id`).
- Quick automations preview uses the chosen account, not `accounts[0]`.
- Default reply per account.
- Per-account team access.

## Tests (batch 1)

- Unit: filter parsing (`ig_account` valid, `none`, junk ignored), saved-filter round trip with and without the new field, badge render rules (0/1/2 accounts), localStorage read with a stale id.
- Real database (`*.integration.test.ts`): the list query returns only the chosen Instagram account's chats; `none` returns chats whose account is null; another workspace's account id returns nothing; B's send refuses another workspace's `whatsapp_config_id`.
- Existing inbox and number-filter tests keep passing unchanged.

## Done means

`npm run typecheck`, `npm run lint`, the changed files' tests, then one `npm run test:all:local` (known local-only failures: follow-ups x3, phase3-schema x3, ai-tenancy x1, cross-tenant x1). Feature inventory row added in `docs/architecture/bodhinox-functionality.md`. `graphify update .` run.
