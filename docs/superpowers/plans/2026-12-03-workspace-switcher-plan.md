# Workspace switcher and "All workspaces" page

Date: 2026-12-03. Design: Fable 5.2. Build: Opus 5.5.

## Goal

One login owns or belongs to several workspaces (one per business). The user can see all of them, switch in one click, and create a new one, without using `/w/<slug>` links. A user with one workspace sees almost no change.

The name stays "workspace" everywhere.

## What exists (do not rebuild)

- `accounts` + `account_memberships`; the session carries one active workspace.
- Switch: `createClient().auth.switchAccount(accountId)` → `POST /api/auth/switch` → `switchTenant` (checks membership, sets the access cookie). Used by `src/app/w/workspace-link.tsx` and `src/app/join/[token]/page.tsx`: copy their "switch, then hard navigate" pattern.
- Create: `POST /api/account/workspaces { name, slug? }` (`src/lib/account/workspaces.ts`, cap `MAX_OWNED_WORKSPACES`, rate limited), UI in `CreateWorkspaceCard` (`src/components/settings/privacy/account-cards.tsx`).
- `GET /api/account/workspaces?slug=` resolves one link among the caller's memberships.
- Sidebar account menu (`src/components/layout/sidebar.tsx`) already shows the workspace name and role chip.

## Parts

### A. List API

`GET /api/account/workspaces` with no `slug`: the caller's own memberships only.

```
{ workspaces: [{ accountId, name, slug, role, current, isDemo,
                 whatsappNumbers: number, instagramAccounts: number,
                 channels: { whatsapp: string[], instagram: string[] } }] }
```

- `channels.whatsapp`: display names (or masked phone numbers as the numbers list shows them) of connected numbers, at most 3. `channels.instagram`: `@username` of non-disconnected accounts, at most 3. Counts are the full totals.
- Read memberships with the identity/auth role as `resolveWorkspaceLink` does; read each workspace's channel summary inside `withTenant` for that workspace (the caller is a member of it). Never accept an account id from the browser for this route. No tokens, phone number ids or secrets in the response.
- Sorted: current first, then by name. Capped at 50. `Cache-Control: private, no-store`.
- The existing `?slug=` behaviour is unchanged.

### B. Switcher in the sidebar

A workspace switcher reachable in one click from the sidebar, in both the collapsed rail and the expanded sidebar (desktop and the mobile drawer). Put it where the workspace name already shows (the account menu), as its first section:

- Header row: current workspace name, role chip (existing), and a small check.
- "Switch workspace": the other workspaces (up to 6, then "All workspaces…"). Each row: initial avatar, name, and a muted second line with its channels ("+91… · @username", or "No channels yet").
- "All workspaces" → `/workspaces`. "Create workspace" → opens the create dialog (part D).
- With exactly one workspace: no "Switch workspace" list; "Create workspace" and "All workspaces" still show.
- Choosing a workspace: disable the menu, call `switchAccount`, then `window.location.assign('/')` (the app's signed-in home) so every cache and realtime channel resets. On failure: a toast, stay put.
- Keyboard and screen-reader support through the existing dropdown-menu component. No new colours; reuse the menu, avatar and chip classes already in `sidebar.tsx`.

### C. "All workspaces" page: `/workspaces`

Inside the dashboard layout. Title "Workspaces", a "Create workspace" button, and a responsive grid of cards from the list API:

- Card: name, role chip, "Current" badge on the active one, channel lines (WhatsApp numbers, Instagram accounts; "No channels connected" when none), and one button: "Open" (switches, then goes home) or, for the current one, "Workspace settings" → `/settings?tab=workspace` (use the tab id the settings page really uses).
- Demo workspace (`isDemo`): a muted "Demo" badge.
- Empty/error/loading states follow the existing page patterns (`PageLoading`, the settings error text).
- Add the page to the settings search index or sidebar sections only if that is the existing pattern for top-level pages; do not add a new sidebar icon.

### D. Create dialog

One dialog used by the switcher and the page: workspace name (required), link name (optional), the same validation and error texts as `CreateWorkspaceCard`. Move the shared form logic out of `CreateWorkspaceCard` into one component both use; the Settings card keeps working and looking the same. After success the session is already switched (cookie): go to `/settings?tab=channels` (the real channels tab id) so the user connects WhatsApp and Instagram straight away.

### E. Text

All strings in `messages/en.json`, `es.json`, `ko.json`, `pt.json` (targeted insertions; do not re-serialise the files). Update `Settings.privacy.create.description` only if it still says something untrue.

## Rules

- No migration.
- Membership is the only authority: the list shows only the caller's memberships; switching goes only through `switchTenant`. A removed member's stale list entry fails the switch with the existing error.
- Mutations keep their origin/CSRF checks (`assertMutation`); the new GET has none to add.
- Nothing customer-identifying in logs.
- Not in this change: unread counts across workspaces, copying flows between workspaces, changing plan limits or add-ons, a post-login workspace chooser.

## Tests

- Unit: the list route (no session → 401; shape; `?slug=` path unchanged), the switcher's row model (0, 1, 7 other workspaces), the shared create form.
- Real database (`*.integration.test.ts`): user A in workspaces W1 and W2, user B in W3: A's list has exactly W1 and W2 with the right roles, counts and `current`; nothing of W3; a disconnected Instagram account and a removed number are not listed; after A is removed from W2 the list drops it and `switchTenant` to W2 is refused.
- Playwright (one spec, existing fixtures): create a second workspace from the switcher, land in it, switch back through the switcher, see the first workspace's name.

## Done means

`npm run typecheck`, `npm run lint`, the changed files' tests, one `npm run test:all:local` run and the new Playwright spec through `npm run test:e2e:local -- <spec>`. Feature inventory row in `docs/architecture/bodhinox-functionality.md`; the deployment runbook needs no change unless an env var is added (none expected). `graphify update .`.
