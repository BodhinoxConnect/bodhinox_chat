# P4: the whole app redesigned, plus the store builder (System B, 2026-12-24)

Branch `V1_UI_Change_P4`. Its parents are P3 and main at `f7902dc80` (21 December 2026), so P1 to P3 as they landed in main are already inside it.

- **What P4 adds:** `git diff f7902dc80 origin/V1_UI_Change_P4`. Do not compare with P3: that also shows everything main gained since.
- Like P1 to P3 it is a reference branch: never merge it whole. Take it module by module, as in `SYSTEM_A_GUIDE.md`.
- The step by step history stays on System B in `ui/overhaul-shell-cleanup`.

## What changed

| Area | What is new | Plan or notes |
|---|---|---|
| All screens | One calm Apple pattern, one confirm window, readable colours, plain words for stored codes, phone fixes | `ALL_SCREENS_POLISH_PLAN.md`, `docs/product/ui-pattern.md` |
| Khaga Ads Manager | Its own place in the sidebar, new home, side menu, Setup on the page, lead form and audience tools | `ADS_SALES_REDESIGN_PLAN.md` |
| Settings | One rail and one pattern; AI setup, behaviour, channels and usage moved here from Khaga AI | `SETTINGS_REDESIGN_PLAN.md` |
| Analytics | New chart kit, custom dashboards, map of India, the chats behind a point | `src/lib/analytics/explore`, `src/components/analytics` |
| Online store | Drafts, preview links, planned publishing, blog, filters, languages, AI changes, many sections | `docs/product/store-builder-server-work.md` |
| Inbox | On a phone, back from an open chat returns to the list; History holds chats whose 24-hour window has closed | `src/components/inbox/inbox-view.tsx` |

## Server work that is real and must come along

- **18 additive migrations**, `20270401100000_shop_drafts_plans` to `20270401101100_shop_storefronts_worker_draft_version`, all for the store. They were later than main's newest on 24 December; date them again if main has moved on, and update `prisma/migration-checksums.json`.
- **New API routes:** `/api/analytics/explore`, `/api/analytics/point`, `/api/commerce/abandoned-carts`, `/api/commerce/discounts/usage`, `/api/commerce/packing-slips`, `/api/commerce/posts/[id]`, `/api/commerce/posts`, `/api/commerce/shop-customers`, `/api/commerce/shop-files/[id]`, `/api/commerce/shop/categories/order`, `/api/commerce/shop/collections/order`, `/api/commerce/shop/products/bulk-edit`, `/api/commerce/store-site/ai-change`, `/api/commerce/store-site/drafts`, `/api/commerce/store-site/plans`, `/api/commerce/store-site/products`, `/api/commerce/store-site/section-writer`, `/api/commerce/store-site/writer`, `/api/meta-ads/reach`, `/api/meta-ads/referrals/people`.
- **New package:** `react-colorful`.
- **Fixes main probably needs soon:**
  - The ads "cost per result" rule paused every website-traffic ad (`src/lib/meta-ads/rules.ts`).
  - `tags.archived_at` was missing from `prisma/schema-inventory.json`, so three requests were refused without a word: the tag picker of chat links, the campaign assistant and the flow builder. The assistant also asked the data client for `contact_lists`, which it does not know. See `src/lib/data/contracts.ts` and `src/app/api/ai/campaign-assistant/route.ts`.
  - Shop links stayed long on a shop's own web address (`src/components/shop-public/shop-nav.tsx`).

## Screens that still show sample data

These are designs without a backend. Build the backend or keep them hidden; do not ship them as they are. The files are in `src/components/*/preview/` and `src/components/settings/**/preview-*`: agents, analytics reports, campaigns, lead routing in flows, Instagram tools, sales and tasks, tickets, website cards, languages.

- **Inbox, first to fix:** the reply box names a made-up teammate ("Priya Sharma is also in this chat") on about one in three chats. It is `SameChatWarning` in `src/components/inbox/preview/inbox-preview.tsx`, used in `message-composer.tsx`. The live version already exists: `CollisionBanner` and `CollisionSendWarning`.
- **Polish with AI** in the same file is a local sample rewrite.

## Checked on System B

| Check | Result |
|---|---|
| Type check, lint, production build | Clean (3 older lint warnings) |
| Unit tests | 18,722 passed, 5 failed: translations only (`src/i18n/messages.test.ts`) |
| Database tests | All files passed earlier; the ones touching the last fix passed again |
| Playwright | Full run 159 passed, 27 failed, 1 skipped; all 27 fixed and passed when run again. Not run once more as a whole |
| 108 main screens on the production build | All open |

The last fix (tags and lists) came after the Playwright runs and the full unit run. The unit tests around it, seven database test files, the build and the 108 screens were run after it.

## Known and open

- Translations: Hindi misses about 2,700 texts; German, French, Chinese and Arabic are near 91% where the test asks for 95%. CI fails until that is done.
- The Online store page loaded once without its styling on a phone. It did not happen again in about 35 tries, and the cause is not known.
- `store-builder-server-work.md` lists what the store still lacks, such as gift cards and coupons for chosen products.

## Files both sides changed

These 97 files conflict with main as of 24 December. Take them by hunks:

- `docs/architecture/bodhinox-functionality.md`
- `docs/deployment/railway.md`
- `docs/release/feature-flags.md`
- `messages/en.json`
- `messages/es.json`
- `messages/hi.json`
- `messages/ko.json`
- `messages/pt.json`
- `prisma/migration-checksums.json`
- `src/app/(dashboard)/ads/page.tsx`
- `src/app/(dashboard)/appointments/page.tsx`
- `src/app/(dashboard)/broadcasts/[id]/page.tsx`
- `src/app/(dashboard)/broadcasts/page.tsx`
- `src/app/(dashboard)/contacts/page.tsx`
- `src/app/(dashboard)/dashboard-shell.tsx`
- `src/app/(dashboard)/forms/web/page.tsx`
- `src/app/(dashboard)/settings/page.tsx`
- `src/app/(link-page)/s/[handle]/links/page.tsx`
- `src/app/api/ai/campaign-assistant/route.ts`
- `src/app/api/cross-tenant.routes.integration.test.ts`
- `src/components/ads/campaigns-panel.tsx`
- `src/components/ads/create-ad-dialog.tsx`
- `src/components/ads/lead-forms-panel.tsx`
- `src/components/ads/leads-table.tsx`
- `src/components/ai/features/features-panel.tsx`
- `src/components/ai/knowledge/knowledge-panel.tsx`
- `src/components/ai/knowledge/source-dialogs.tsx`
- `src/components/analytics/analytics-ui.test.tsx`
- `src/components/analytics/insights/calls-tab.tsx`
- `src/components/analytics/insights/campaigns-tab.tsx`
- `src/components/analytics/insights/charts.tsx`
- `src/components/analytics/insights/context.tsx`
- `src/components/analytics/insights/conversations-tab.tsx`
- `src/components/analytics/insights/failures-tab.tsx`
- `src/components/analytics/insights/overview-tab.tsx`
- `src/components/analytics/insights/parts.tsx`
- `src/components/analytics/insights/team-tab.tsx`
- `src/components/analytics/reports/saved-reports.tsx`
- `src/components/analytics/webchat/webchat-tab.tsx`
- `src/components/appointments/appointment-sheet.tsx`
- `src/components/broadcasts/step1-choose-template.tsx`
- `src/components/broadcasts/step2-select-audience.tsx`
- `src/components/broadcasts/step4-schedule-send.tsx`
- `src/components/calls/call-history/call-row.tsx`
- `src/components/commerce/catalogue-admin/new-arrivals-dialog.tsx`
- `src/components/commerce/orders/order-timeline.tsx`
- `src/components/commerce/orders/order-view.tsx`
- `src/components/commerce/payments/create-payment-link-dialog.tsx`
- `src/components/commerce/payments/offline-payment-dialog.tsx`
- `src/components/commerce/settings/delivery-options.tsx`
- `src/components/commerce/settings/link-page-card.tsx`
- `src/components/commerce/settings/marketing-settings-card.tsx`
- `src/components/contacts/lists-tab.test.tsx`
- `src/components/contacts/lists-tab.tsx`
- `src/components/contacts/segment-builder-dialog.tsx`
- `src/components/contacts/segment-builder-fields.test.ts`
- `src/components/contacts/segments-tab.tsx`
- `src/components/flows/flow-builder.tsx`
- `src/components/flows/flow-canvas.tsx`
- `src/components/flows/flow-editor-shell.tsx`
- `src/components/flows/flow-preview.tsx`
- `src/components/flows/header.tsx`
- `src/components/flows/nodes/ig-link-buttons.tsx`
- `src/components/inbox/contact-sidebar.tsx`
- `src/components/inbox/conversation-list.tsx`
- `src/components/inbox/send-payment-link-dialog.tsx`
- `src/components/layout/account-menu.tsx`
- `src/components/layout/header.tsx`
- `src/components/layout/sections-routes.test.ts`
- `src/components/layout/sections.ts`
- `src/components/settings/api-keys-settings.tsx`
- `src/components/settings/channels-section.tsx`
- `src/components/settings/commerce-followups-editor.tsx`
- `src/components/settings/inbox/routing-rules-card.tsx`
- `src/components/settings/integrations-section.tsx`
- `src/components/settings/members-tab.tsx`
- `src/components/settings/notification-preferences.tsx`
- `src/components/settings/profile-form.tsx`
- `src/components/settings/settings-rail.tsx`
- `src/components/settings/template-manager.tsx`
- `src/components/settings/webchat/webchat-section.tsx`
- `src/components/settings/workspace-section.tsx`
- `src/components/templates/template-editor-dialog.tsx`
- `src/components/templates/template-language-select.tsx`
- `src/components/templates/template-library-dialog.tsx`
- `src/i18n/request.test.ts`
- `src/i18n/request.ts`
- `src/lib/analytics/insights.ts`
- `src/lib/commerce/catalogue/product-csv.ts`
- `src/lib/data/contracts.ts`
- `src/lib/jobs/lanes.ts`
- `src/lib/meta-ads/leads.ts`
- `src/lib/settings/settings-index.test.ts`
- `src/lib/settings/settings-index.ts`
- `src/lib/support/areas.ts`
- `src/lib/web-forms/drafts.integration.test.ts`
- `src/lib/web-forms/drafts.ts`
