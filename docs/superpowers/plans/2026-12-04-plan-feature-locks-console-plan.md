# Plan feature locks, per-workspace overrides and the super admin console

Date: 2026-12-04. Design: Fable 5.2. Build: Opus 5.5. Approved by the owner on 2026-12-04.

## Goal

1. Plans lock whole features, not only counts. The website, the app and the console read one catalogue.
2. A platform super admin can lock or unlock any feature and change any count for one workspace.
3. The console shows who owns which workspaces, and each workspace's channels, usage and team, without customer content.

## Rules for every part (from CLAUDE.md, do not weaken)

- Every domain query runs inside `withTenant`; `account_id` is the tenancy boundary. Console reads go only through `crm_platform_*` SECURITY DEFINER functions executed by `bodhinox_platform` (no table grants).
- Additive migrations only; never edit a deployed migration. Timestamps later than main's latest (`20261225000000`). Update `prisma/migration-checksums.json` the way the repo's tooling does and run `npx vitest run src/lib/db/migrations-lint.test.ts`.
- Never expose tokens, verify tokens, secrets, password hashes, message text, contacts, order details or revenue through the console. Counts and channel metadata only.
- Mutations keep `assertMutation` (origin + CSRF); platform mutations go through `requirePlatformAdmin` with a permission, a reason, and both audit trails.
- A lock never deletes data and never refuses inbound (customers writing in, webhooks from Meta). It refuses new actions with HTTP 402 `plan_limit` (`PlanLimitError`) and the UI shows an upgrade prompt. Reading existing data stays allowed unless a part says otherwise.
- A lock never loosens security: restrictions already stored (for example a member limited to some channels) stay enforced when the feature that sets them is locked.
- No customer content or secrets in logs.
- Strings in `messages/en.json`, `es.json`, `ko.json`, `pt.json` by targeted insertion (do not re-serialise the files).
- UI: Apple-style, quiet; reuse existing components and classes (`UpgradeBadge`, console-ui). No new colours.
- Use the ponytail skill in lite mode: smallest change that fully does the part, finishing every caller, test and fixture it touches.

## Part A. Feature switches (branch `feat/plan-feature-locks`, migration `20261226000000_plan_feature_locks`)

### A1. New keys in `FEATURES` (`src/lib/billing/entitlements-catalogue.ts`)

| Key | Name shown | What it locks |
|---|---|---|
| `broadcasts` | Campaigns | creating, sending and scheduling campaigns (dashboard, `/api/whatsapp/broadcast`, `/api/v1/broadcasts`, API campaigns); checked again when a queued or scheduled campaign starts, following the existing `campaign_scheduling` check in `lib/jobs/scheduled-audience.ts` |
| `ai_assistant` | AI replies and AI agents | AI auto-reply (skipped silently on inbound, the message is still stored and routed), AI agents create/update/activate, knowledge sources add/crawl, playground, AI helper actions, Instagram AI comment replies. Gate at the same choke points where AI credits are checked |
| `meta_ads` | Meta ads | `/api/meta-ads/*` mutations and connecting an ad account. Lead and ad webhooks from Meta keep being stored |
| `api_access` | API keys and webhooks | creating API keys and webhook endpoints; `/api/v1/*` requests answer 402 `plan_limit`; outbound webhook deliveries are not enqueued while off (one check at the enqueue choke point) |
| `advanced_reports` | Team and campaign reports | `/api/analytics` team and campaign report endpoints and `/api/reports`; the main analytics overview and conversations stay |
| `member_channel_access` | Per-member channel access | changing a member's channel restrictions (`/api/account/members/[id]/channels`); stored restrictions stay enforced; removing a restriction (back to all channels) stays allowed |
| `audit_log` | Audit log | reading `/api/audit-log`; rows are always written |

Add `FEATURE_GROUPS` (ordered groups of keys, exported from the catalogue, no imports) for the plan panel, pricing page and console: Messaging and campaigns (`broadcasts`, `campaign_scheduling`, `click_tracking`, `retargeting`, `api_campaigns`), Channels (`instagram`), AI (`ai_assistant`), Sell (`storefront`, `courier_shipping`, `appointments`, `online_meetings`, `meta_ads`), Data and team (`contact_export`, `workspace_attributes`, `advanced_reports`, `member_channel_access`, `audit_log`), Developers (`api_access`). A unit test asserts every feature is in exactly one group.

### A2. Plan values (new plan versions)

| Feature | free | basic | pro | scale | enterprise |
|---|---|---|---|---|---|
| instagram | on | on | on | on | on |
| broadcasts, campaign_scheduling, click_tracking, contact_export, ai_assistant, meta_ads, appointments, storefront | off | on | on | on | on |
| online_meetings, courier_shipping, retargeting, api_campaigns, workspace_attributes, api_access, advanced_reports, member_channel_access | off | off | on | on | on |
| audit_log | off | off | off | on | on |

Limits are not changed.

### A3. Migration

- `CREATE OR REPLACE FUNCTION crm_plan_feature_keys()` as a superset in `FEATURES` order (the unit test `entitlements-catalogue.test.ts` compares; keep grants, see `baseline.test.ts`).
- A missing key reads as off. So every plan, enterprise included, gets a new version through `crm_platform_publish_plan_version` (never a raw UPDATE of terms), as `20261216000000_plan_catalogue_pricing` does: live limits kept, features set to the table above. Enterprise: every key on (the enterprise lock only refuses turning a feature off).
- Then re-pin every subscription that has a `plan_version_id` to the current version of its plan (the owner decided existing workspaces follow the plans). Record it in the platform audit trail the way `crm_platform_move_plan_subscribers` does (use that function if it fits a migration; otherwise the same statements with a migration actor).
- Re-pinning can tighten limits for workspaces on old versions. They must be brought within the limits by the existing downgrade archive (`enforcePlanLimits`, never deletes). Find how a provider-reported plan change triggers it; reuse that (a queued job per moved account inserted by the migration, or an idempotent worker step). If nothing reusable exists, add a small worker job. Queue before acknowledging; make it safe to run twice.

### A4. Server checks

`requireFeature` (or `getEntitlements(...).features.x` where a silent skip is right) at every entry point in A1. Add the names to `FEATURE_NAMES`. Public API and jobs included, not only dashboard routes.

### A5. App UI

- Sidebar and page search (`components/layout/sections.ts`, `sidebar.tsx`, `page-search-navigation.ts`): a locked section stays visible with the existing amber "Upgrade" pill pattern; opening it shows one shared locked state (`FeatureLocked`: feature name, one line, button to `/settings?tab=plan`) instead of an error. Use `planAllows` (true while the plan is unknown).
- Settings tabs for API, audit log, ads, and the member channel access control: same locked state or `UpgradeBadge`.
- Plan panel (`components/settings/plan-panel.tsx`): features grouped by `FEATURE_GROUPS`.
- Plan picker (`components/settings/billing/plan-picker.tsx`) and the marketing pricing page (`src/app/(marketing)/pricing`): under each plan, the feature list and the headline counts (team members, WhatsApp numbers, Instagram accounts, contacts, AI credits, storage) read from the live plan rows, plus a comparison table on the pricing page. No hard-coded per-plan claims.

### A6. Tests

- Unit: catalogue/SQL key equality, groups, plan picker and pricing rendering from plan rows.
- Real database: for each new key, a free workspace is refused with 402 `plan_limit` and a plan with it on is allowed; inbound message with `ai_assistant` off is stored and gets no AI reply; a member's stored channel restriction is still enforced with `member_channel_access` off; `/api/v1` with `api_access` off answers 402; the migration leaves a workspace without a subscription (enterprise) with every feature on.
- Existing tests that create workspaces on a plan without the new keys must be updated, not weakened.

### A7. Docs

`docs/billing-limits.md`, the feature inventory (`docs/architecture/bodhinox-functionality.md`), the deployment runbook if a step is needed. Copy this spec to `docs/superpowers/plans/2026-12-04-plan-feature-locks-console-plan.md`.

## Part B. Per-workspace overrides, backend only (branch `feat/workspace-entitlement-overrides`, migration `20261227000000_entitlement_overrides`)

No console UI in this part (part D builds it against the API below).

### B1. Data

Table `account_entitlement_overrides`: `account_id uuid PRIMARY KEY`, `features jsonb NOT NULL DEFAULT '{}'` (feature key -> boolean), `limits jsonb NOT NULL DEFAULT '{}'` (limit key -> non-negative integer, or JSON null = unlimited; an absent key = no override), `reason text NOT NULL`, `set_by_email text NOT NULL`, `expires_at timestamptz NULL`, `updated_at timestamptz NOT NULL DEFAULT now()`. FORCE RLS. Tenant roles never write it. Reads by the app and worker go through a SECURITY DEFINER function scoped to `app.account_id` (the pattern of `billing_addon_totals()` / `billing_trial_window`), returning only features, limits and expires_at.

### B2. Resolution (`src/lib/billing/entitlements.ts`)

`getEntitlements` applies an unexpired override after the plan terms: an overridden feature wins over the plan; an overridden limit replaces the plan's limit, and add-ons still add to a finite value. `Entitlements` gains `overridden: { features: Feature[]; limits: LimitKey[] }`. The downgrade archive (`enforcePlanLimits` / `planTerms`) must evaluate the same effective limits. One query per call as today; the unlimited fast path in `requireRoomFor` stays.

`/api/account/plan` returns `overridden` so the plan panel can show "Adjusted by Bodhinox for this workspace" on those rows (small text, 4 locales).

### B3. Platform functions and API

- New permission `entitlements` in `src/lib/platform/permissions.ts`, granted to `super_admin` only.
- `crm_platform_entitlements(p_account)` (read): plan id, name, version; per feature: plan value, override value or null; per limit: plan value, add-on extra, override (absent/null/number), current usage through `crm_platform_usage_value`; the override row's reason, set_by_email, updated_at, expires_at.
- `crm_platform_set_entitlement_overrides(p_account, p_features, p_limits, p_expires_at, p_admin_email, p_reason)`: validates keys against `crm_plan_feature_keys()` / `crm_plan_limit_keys()`, value types, reason 3..500 chars, expires_at in the future or null; replaces the whole override set (two empty objects delete the row); writes the platform audit row and the tenant audit row in the same call (before/after key lists, no values that are customer content).
- `GET /api/platform/tenants/:id/entitlements` (permission `read`) ->
  `{ plan: { id, name, version }, features: [{ key, plan: boolean, override: boolean | null, effective: boolean }], limits: [{ key, plan: number | null, addon: number, override: number | null | undefined, effective: number | null, used: number | null }], override: { reason, setByEmail, updatedAt, expiresAt } | null }`
  (`override` on a limit: `undefined`/absent = none, `null` = unlimited.)
- `PUT /api/platform/tenants/:id/entitlements` (permission `entitlements`, `assertMutation`), strict body `{ features: Record<string, boolean>, limits: Record<string, number | null>, expiresAt: string | null, reason: string }` -> the GET shape plus `archived: number | null, archiveFailed: boolean`. After a change that lowers an effective limit, run `enforcePlanLimits` as `changeSubscription` does.
- Types in `src/types/platform.ts`.

### B4. Tests

Unit: merge rules (feature on/off both ways, limit lower/higher/unlimited, add-on on top, expired ignored). Real database: an override unlocks a feature for a free workspace and locks one for a pro workspace; another workspace is unaffected; tenant roles cannot read another workspace's row or write any row; both audit rows are written; a `support`/`billing` platform role is refused the PUT; expired override stops applying; lowering a limit archives the excess and deletes nothing.

## Part C. Console data, backend only (branch `feat/platform-console-data`, migration `20261228000000_platform_console_data`)

No page changes in this part. New read-only `crm_platform_*` functions (SECURITY DEFINER, `SET search_path`, REVOKE from PUBLIC, EXECUTE to `bodhinox_platform` only; owner SELECT policies for FORCE RLS tables as earlier platform migrations add them), wrappers in `src/lib/platform/db.ts`, lib functions, routes under `/api/platform` (permission `read`, rate limited as the others), types.

- Owners list `GET /api/platform/owners?search=&cursor=&limit=`: one row per `accounts.owner_user_id`: user id, name, email, signed up, last sign-in, workspace count, and `workspaces[]` (account id, name, slug, created at, `isMain` = the owner's oldest workspace, `isDemo`, resolved plan id and version, subscription state, lifecycle status, connected WhatsApp numbers, Instagram accounts, member count). Search matches owner name/email and workspace name/slug. Newest owner first, cursor paging like the tenants list.
- Owner detail `GET /api/platform/owners/:userId`: the same plus whether MFA is enrolled, and the trial record (`billing_trials`: started, ends, which workspace) without anything else.
- Workspace channels `GET /api/platform/tenants/:id/channels`: WhatsApp numbers (id, display_name, phone_number_id, waba_id, status, is_default, quality_rating, messaging_limit_tier, name_status, connected_at, health_checked_at, health_error code only, meta_account_event and its time) and Instagram accounts (id, username, name, status, connection_kind, connected_at, disconnected_at, token_expires_at, last_webhook_at, last_error_code, webhook_subscribed_at), plus `workspace_channels` enabled flags. Never access_token, verify_token, forms keys, access_token_enc, scopes are fine.
- Workspace activity `GET /api/platform/tenants/:id/activity?days=30` (7..90): sums from `analytics_daily`: messages in, messages out, messages by channel, conversations opened, conversations resolved, AI replies, AI handoffs, paid orders (count), bookings (count); and a per-day series of messages in/out for a small chart. Not revenue_minor.
- Workspace team `GET /api/platform/tenants/:id/members`: name, email, role, joined, last sign-in, channel-limited yes/no.
- Tenant detail (`crm_platform_tenant` replaced by a superset in the new migration): add owner user id and owner name, `is_main`, `is_demo`, payment method on file (boolean: an authorised provider subscription exists), trial window (started, ends).

Tests (real database, in the style of `console.integration.test.ts`): each function returns only the asked workspace/owner; no secret column appears in any payload (assert on the JSON keys and on a seeded token string not being present); a non-platform role cannot execute the functions; `isMain` is the oldest of the owner's workspaces; a disconnected Instagram account is listed with its status.

## Part D. Console pages (after A, B and C are merged; branch `feat/platform-console-redesign`)

- Subscribers: a "By owner" view (default) with one expandable row per owner and their workspaces ("Main" / "Additional" badges), and the existing "All workspaces" table as the second view. Filters keep working in both.
- Owner page `/platform/owners/[id]`.
- Workspace page in tabs: Overview, Plan and features (lock/unlock switches and count overrides with source "Plan" / "Set by admin", reason, optional end date), Channels, Usage (meters against effective limits, 30-day activity), Team, Controls (suspend, support access, delete as today).
- Plans page: features grouped by `FEATURE_GROUPS`, a side-by-side comparison of all plans.
- Playwright: one spec covering the owner view, a feature unlock for a free workspace and the app reflecting it.
