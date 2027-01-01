# Plan limits: what each limit does at and over its value

The catalogue is Free, Starter (id `basic`), Growth (id `pro`), Scale (id `scale`) and
Enterprise. Plans are edited in the platform console (Plans & prices) and published as numbered
versions. Every limit is a key in a plan's `limits`; a missing key or JSON `null` means
unlimited. A workspace with no subscription row resolves to `enterprise`, which is
unrestricted and cannot be given a finite limit or lose a feature (`plan_locked`). Only
workspaces created before every new workspace was given a plan are in that state: a new
workspace (email or Google sign-up, "create workspace") starts on `NEW_WORKSPACE_PLAN`;
when that is unset, a person's first new workspace starts on a 7-day Growth (`pro`) trial
with no card (`NEW_WORKSPACE_TRIAL_PLAN`, `NEW_WORKSPACE_TRIAL_DAYS`; 0 turns it off; adding a
payment method at checkout makes it 14 days from its start, `NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT`), and
any later one on the lowest plan in the catalogue (`free`). A
suspended, cancelled or incomplete subscription resolves to `free`. A subscription is
held to the plan version it was pinned to when the plan was applied; renewals keep the
pin, and moving subscribers to a newer version is a separate, previewed, audited admin
action.

In the platform console these older workspaces with no subscription row are their own state,
"No subscription (unlimited)" (`legacy`): counted apart from Free on the Overview, a separate
Subscribers filter, and named so in the subscribers CSV export.

The source of truth is `LIMIT_POLICY` in `src/lib/billing/entitlements-catalogue.ts`
(a unit test checks that this page names every key).

## Features

A plan's `features` switch whole features on or off; a missing key is off. A locked feature
never deletes anything and never refuses inbound (customer messages, Meta webhooks, lead
forms): it refuses new actions with 402 `plan_limit`, and the app keeps the page in the
navigation with an Upgrade pill and shows "not in your plan" in place of the page. Plan
values since `20261229000000_plan_feature_locks` (which re-pinned every subscription to
these versions and queued the downgrade archive for each moved workspace):

| Key | free | basic | pro | scale | enterprise | Where it is checked |
|---|---|---|---|---|---|---|
| `instagram` | on | on | on | on | on | Instagram connection and messaging. Inbound is never dropped while off: messages and comments are stored and routed to the team, with no flow, automation, AI, away message or consent reply (STOP/START is still recorded) |
| `broadcasts` | off | on | on | on | on | creating a campaign (`create-campaign.ts`, `broadcast-core.ts` for `/api/whatsapp/broadcast` and `/api/v1`, `api-campaign.ts`, Instagram campaigns), test sends, scheduling and resuming (`/api/broadcasts/:id/schedule` PATCH, checked inside the update's transaction; `/api/whatsapp/broadcast/:id/resume`), each scheduled-automation occurrence (`scheduled-audience.ts`, turned off on refusal) and each dispatch pass (`broadcastDispatchable`, in its own transaction: a campaign already queued is held, nothing more is sent, Resume after upgrading; its page says "Held: your plan does not include campaigns"). Cancelling and reading results stay allowed |
| `campaign_scheduling` | off | on | on | on | on | creating a scheduled campaign, moving a schedule (`/api/broadcasts/:id/schedule` PATCH with a new time; Send now and Cancel do not need it) and each scheduled-automation occurrence that sends |
| `click_tracking` | off | on | on | on | on | a campaign or `POST /api/v1/broadcasts` with a template whose link button is tracked. Flow tracked links are sent as the original URL, untracked, when off (no new token; an earlier attempt's token is reused so a retry sends the same message); the send is never refused |
| `contact_export` | off | on | on | on | on | as before |
| `appointments` | off | on | on | on | on | new bookings (staff and public), rescheduling and settings writes (hours, offerings, staff, forms, settings). Existing bookings stay readable and can be cancelled, marked done or no-show, edited (notes, details), and their tasks, meetings and messages handled; the public manage link still shows, cancels and downloads the calendar file (rescheduling and new slots answer 404). The page shows a notice above the existing work, with New booking hidden |
| `storefront` | off | on | on | on | on | the public store (catalogue, cart, checkout, product images) and the store editor. An order already placed stays reachable from its link: view, status, returns and its digital-product download links |
| `ai_assistant` | off | on | on | on | on | `reserveAi` before every provider call and `requireAiBudget` (playground, helpers, generators, flow AI step, goals, intents); AI auto-reply is skipped on inbound (the message is stored and routed as with AI off; a handoff-on-unavailable setting still hands the chat over; the AI activity log records a skipped row with reason `plan_feature` for a thread the agent would otherwise have answered); creating and updating AI agents; adding, editing, re-crawling and re-indexing knowledge sources; turning on and approving Instagram AI comment replies |
| `meta_ads` | off | on | on | on | on | every `/api/meta-ads/*` mutation except disconnecting, dismissing or rechecking a change, resolving conversions, turning a rule off, erasing a lead (`DELETE /api/meta-ads/leads/:id`, personal data) and deleting a saved ad template. Lead and ad webhooks keep being stored. Background jobs stop acting: rules, audience sync, deal events and insights sync are not queued and a queued one does nothing; a queued Conversions API event settles as skipped (`disabled`) without a call. Object and lead syncs keep running so stored data stays current |
| `online_meetings`, `retargeting`, `workspace_attributes` | off | off | on | on | on | as before |
| `courier_shipping` | off | off | on | on | on | connecting a courier and requesting a new shipment. Assign courier again and retry pickup on a shipment that already exists stay allowed, as do cancelling, labels and tracking |
| `api_campaigns` | off | off | on | on | on | API campaigns (`api-campaign.ts`) and `POST /api/v1/broadcasts` (which also needs `broadcasts`) |
| `api_access` | off | off | on | on | on | creating API keys and webhook endpoints; every `/api/v1/*` request answers 402 `plan_limit` (read in the same transaction as the key's creator check); outbound webhook events are not queued while off (`dispatchWebhookEvent`, payment-link webhooks). Listing and revoking keys and endpoints stay allowed |
| `advanced_reports` | off | off | on | on | on | `/api/analytics` team, agents, campaigns and campaign comparison; saved reports, report files, schedules and share links (`/api/analytics/reports*`, `/api/reports/shared/*`). The analytics overview and conversations stay. A due scheduled report is paused instead of sent (`pause_reason` `plan`, shown on the schedule; resume after upgrading); pausing and deleting schedules and saved reports stay allowed |
| `member_channel_access` | off | off | on | on | on | restricting a member to some channels (`setMemberChannels`, mode `selected`). Stored restrictions stay enforced; opening a member up to every channel stays allowed |
| `audit_log` | off | off | off | on | on | reading `/api/audit-log` and its export; rows are always written |
| `web_chat` | off | off | off | off | off | V1.2 website chat (`20270204200000_web_chat_tables`, behind `WEBCHAT_ENABLED`): creating a website chat widget and changing one (`createWidget`, `updateWidget` in `src/lib/webchat/widgets.ts`). Switching a widget off and deleting it stay allowed. No plan version sets it yet (a missing key reads as off, enterprise included) until the owner publishes versions in Platform > Plans or sets a per-workspace override. While `WEBCHAT_ENABLED` is off the key is left out of `GET /api/account/plan` and the pricing catalogue |
| `web_chat_unbranded` | off | off | off | off | off | V1.2 website chat (`20270209300000_web_chat_unbranded_plan_key`, behind `WEBCHAT_ENABLED`): hiding the widget's "Powered by Bodhinox Connect" line. Switching it on is refused without the feature (`updateWidget`), and the line is also decided on the server at every load (`publicAppearance`), so it returns within 15 seconds of losing the feature. Off everywhere until the owner sets it on a plan or as a per-workspace override; left out of the customer plan payloads while `WEBCHAT_ENABLED` is off |
| `shop_unbranded` | off | off | off | off | off | v1.4-g (`20270224200000_shop_white_label`, behind `SHOP_WHITE_LABEL_ENABLED`): switching on **Remove Bodhinox branding** for the shop (`saveShopBranding`). Switching it off stays allowed. The feature is also checked at every read (`shopUnbrandedTx`), so the name returns when the plan loses it: at once on order links, the unsubscribe page and emails, within 90 seconds on the shop's pages. Off everywhere until the owner sets it on a plan or as a per-workspace override; left out of the customer plan payloads while the switch is off |
| `link_page_plus` | on | on | on | on | on | v2.4-e1 (`20270303100000_link_page_v2`, behind `LINK_PAGE_V2_ENABLED`; turned on for every plan and every earlier plan version by `20270303100020_link_page_plus_all_plans`, owner decision 18 December 2026): up to 100 links on the link-in-bio page, checked in `saveLinkPage` (saving more than 12) and at every read (`getLinkPage`, `loadPublicLinkPage`). Without it the page shows and edits its first 12 links; a save keeps the stored links after the 12th. The page without a shop has its own key, `link_page`. Left out of the customer plan payloads while the switch is off |
| `link_page` | on | on | on | on | on | fix-h (`20270309300000_link_page_standalone`, behind `LINK_PAGE_V2_ENABLED`; turned on for every plan and every earlier plan version by `20270309300100_link_page_all_plans`, owner decision 18 December 2026): the link page (`/s/<handle>/links`) shown without a published shop or the `storefront` feature, checked at every read in `withStandaloneLinkPage`. Without it the page needs an open shop as before. `getLinkPageStats` accepts `storefront` or this key. Left out of the customer plan payloads while the switch is off |
| `sms` | off | on | on | on | on | v2.3-a (`20270412100300_plan_feature_sms`, behind `SMS_ENABLED`): connecting an SMS provider, DLT senders and templates, and sending SMS. On for every plan, and every earlier plan version, that has `broadcasts`; the owner can change it in the platform console |
| `messenger` | on | on | on | on | on | v2.3-f (`20270415100800_messenger_plan_keys`, behind `MESSENGER_ENABLED`): Facebook Messenger in the inbox. On for every plan, and every earlier plan version, that has `instagram`; checked when a Page is connected (the next part). Left out of the customer plan payloads while the switch is off |

`FEATURE_GROUPS` in the catalogue orders the features for the plan panel, the pricing page
comparison and the console. The pricing page and the plan picker read the features and the
headline counts (`HEADLINE_LIMITS`) from the live plan rows.

## Policies

| Policy | At or over the limit |
|---|---|
| `hard` | New additions are refused with 402. Existing items are kept. |
| `hard_inbound_exempt` | Manual creates, CSV imports and public-API creates are refused; anything customers create by writing in is always accepted (the workspace may go over). |
| `hard_addon` | Refused before the AI provider is called; AI credit packs add credits past the plan's `ai_messages`. Manual agent replies are never affected. |
| `hard_per_campaign` | Checked per campaign when it is created, not as a running total. |
| `hard_campaign` | New campaigns, API campaign batches and scheduled-automation occurrences are refused with 402; manual agent replies, bot replies to customers who wrote in, and inbound messages never are. |
| `hard_per_file` | Checked for each uploaded file before its body is read; a larger file is refused with 402 and the plan's size in plain words. |
| `per_reply` | How much one AI reply may read; never refuses, the reply quotes less knowledge. |
| `soft` | Shown on the usage meters and warned about; never blocks anything. |

## Limits

| Key | Policy | Counted as |
|---|---|---|
| `seats` | hard | Members plus open invitations. |
| `segments` | hard | Saved segments that are not archived. |
| `lists` | hard | Contact lists that are not archived. |
| `campaign_recipients` | hard_per_campaign | Recipients of one campaign. |
| `active_flows` | hard | Active flows plus draft flows testing with WhatsApp test numbers or Instagram test usernames. |
| `active_automations` | hard | Active automations. Already-active automations are never deactivated. |
| `ai_messages` | hard_addon | AI credits this month (India time): an AI reply is 1 credit, a helper action a quarter (see Metering). Past the plan's credits, unspent AI pack credits are used. |
| `ai_tokens_monthly` | hard_addon | AI tokens this month across every AI feature; a workspace's own monthly token cap also applies (the lower one wins). Unlimited on every plan until the owner sets a number per plan in Platform > Plans; subscribers get it when they are moved to the new version. |
| `monthly_active_contacts` | hard_campaign | Distinct contacts with any message this month. |
| `messages_monthly` | hard_campaign | Outbound messages (agent and bot) this month, plus campaign recipients still queued. |
| `storage_bytes` | hard | Member uploads; mirrored inbound customer media never counts. |
| `whatsapp_numbers` | hard | Connected numbers and numbers mid-setup; a removed number frees its slot. |
| `instagram_accounts` | hard | Instagram accounts that are not disconnected. |
| `appointment_staff` | hard | Practitioners who are not archived. |
| `contacts` | hard_inbound_exempt | Every contact row. |
| `integrations` | hard | Connected Razorpay (commerce), Shopify, WooCommerce, Zoom, Shiprocket and Meta Ads connections. Reconnecting or updating never checks. |
| `sequences` | hard | Sequences that are not archived (WhatsApp and Instagram). |
| `pipelines` | hard | Sales pipelines. |
| `appointment_locations` | hard | Appointment locations that are not archived. |
| `custom_fields` | hard | Custom contact field definitions. |
| `whatsapp_forms` | hard | WhatsApp forms (a deleted form frees its slot). |
| `products` | hard | Storefront catalogue products (`shop_products`) that are not archived. The WhatsApp catalogue mirror synced from Meta never counts. |
| `ai_agents` | hard | AI agents, the default agent included; the flat cap of 20 per workspace (`MAX_AGENTS`) still applies. |
| `knowledge_base_bytes` | hard | Size of the AI knowledge base: every source's `byte_size` (an uploaded file's size; a text, Q&A, website, sitemap or learned source's stored text in UTF-8 bytes) plus documents added without a source. Basic 25 MB, Pro 250 MB, Scale 1 GB (plan versions published by `20261221000000_ai_credits_knowledge_size`); Free and Enterprise unchanged. |
| `knowledge_sources` | hard | Knowledge sources a workspace added (website, sitemap, file, text and Q&A); its one learned-answers source never counts. Free 0, Starter (`basic`) 20, Growth (`pro`) 100, Scale 500. |
| `knowledge_file_bytes` | hard_per_file | The largest single uploaded knowledge file. Free 0, Starter 5 MB, Growth 20 MB, Scale 50 MB. |
| `ai_context_tokens` | per_reply | Tokens of knowledge plus conversation one AI reply may read (see below). Free 0, Starter 4,000, Growth 8,000, Scale 16,000. |
| `web_widgets` | hard | Website chat widgets that are not deleted (V1.2, `20270204200000_web_chat_tables`). No plan sets it yet, so it is unlimited until the owner decides. Not a headline count and no add-on raises it. Left out of the customer plan payloads while `WEBCHAT_ENABLED` is off. |
| `messenger_pages` | hard | Facebook Pages connected for Messenger that are not disconnected (v2.3-f, `20270415100800_messenger_plan_keys`). No plan sets it yet, so it is unlimited until the owner decides. Not a headline count and no add-on raises it. Left out of the customer plan payloads while `MESSENGER_ENABLED` is off. |

Monthly keys reset on the 1st of each month, India time (Asia/Kolkata).

The three knowledge limits were published as new versions of free, basic, pro and scale by
`20270110000000_ai_knowledge_limits`, after pinning every granting subscription of those plans
that was not pinned yet. By the owner's decision, existing subscribers get the new values for
these three keys: every earlier version of those plans was given the same three values (keys
that did not exist before, so no earlier value changed), and a workspace pinned to an earlier
version keeps every other pinned term. For example, an existing Starter workspace now has 20
sources, 5 MB files and 4,000 context tokens, with its earlier knowledge base size, credits and
other limits unchanged. Enterprise stays unlimited.
A missing key or `null` is unlimited, but every plan is still held to fixed ceilings
(`LIMIT_CEILINGS` in `src/lib/billing/entitlements-catalogue.ts`): 1,000 sources, 50 MB per file
and 32,000 context tokens per reply. A workspace with more sources than a new limit keeps them
all; only new sources are refused.

**Context budget.** The prompt builder (`fitKnowledge`, `src/lib/ai/agent-profile.ts`) counts the
conversation sent with the prompt first, then adds the retrieved excerpts best first while they
fit in what is left (an excerpt that does not fit is skipped), at most 24 excerpts of 2,000
characters each. Tokens are counted conservatively (`promptTokenBound`: ASCII at four
characters a token, any other character one token), so a reply in Hindi or Korean quotes fewer
excerpts than one in English. A caller that passes no budget keeps the earlier fixed eight
excerpts. Auto-replies, the draft, the playground and the flow AI step pass the plan's budget
(`loadReplyContextTokens`); when it cannot be read the reply keeps the default rather than failing.

`knowledge_base_bytes` was backfilled from the stored text (uploaded files are not kept, so
their extracted text is what an existing file source counts). Subscribers pinned to an earlier
plan version keep their terms: the migration pins every granting Basic, Pro and Scale
subscription that was not pinned before publishing the new versions.

## Add-ons

Packs (`BILLING_ADDON_PRICES`) raise a finite limit. Kinds:
`extra_seats` (`seats`), `ai_messages`, `extra_numbers` (`whatsapp_numbers`),
`extra_instagram_accounts` (`instagram_accounts`), `extra_staff` (`appointment_staff`) and
`extra_storage` (`storage_bytes`, one unit is one byte: a 10 GB pack is
`"quantity": 10737418240`; at most 1 TiB per pack or purchase, every other kind 1,000,000).

- **AI credit packs** (`ai_messages`) are one-time and never renew. `amount_minor` is the
  pack price. Several sizes may be on sale at once (one entry per distinct `quantity`; a
  repeated size is ignored); the purchase body names the pack as `{ kind, quantity }`
  (`quantity` may be left out only when its kind has one pack). A pack is valid for 90
  days from purchase (`AI_PACK_VALID_DAYS`) and is spent down: each IST month the plan's
  credits are used first, and only usage past them draws from packs, oldest-expiring
  first (`add_ons.used_quarters`). Unused pack credits carry across months until the pack
  ends, then lapse. Packs bought before this change keep their end of the month they were
  bought in, with nothing spent, so they give at least what they gave before. The pack
  never raises the plan's `ai_messages` limit itself, so it is not counted twice.
- **Every other kind is recurring**: `amount_minor` is the price per month; optional
  `amount_minor_quarter` and `amount_minor_year` are the whole-period prices for a quarterly
  or yearly subscription (when unset, `amount_minor` × 3 or × 12; a subscription with no
  interval is monthly). All prices exclude GST, which is added at charge. The first
  purchase covers the rest of the current billing period at the full period price (no
  proration). The add-on then renews with the subscription until an admin cancels it.
- **Renewal**: when the subscription's period moves forward (the one place that records it,
  `commitTransition` in `src/lib/billing/subscriptions.ts`), each active, renewing add-on
  that ended with the old period gets one `pending` row for the new period
  (`add_ons.renews_add_on_id` is unique, so a replayed webhook or a second worker adds
  nothing), then it is charged like a purchase: ok → active, rejected → failed, unknown →
  pending for the reconciliation sweep (never re-sent, never granted without the provider's
  add-on). A failed renewal sends owners and admins one `billing` notification; nothing in
  use is removed or disconnected, only new additions over the limit are refused.
- **Cancel**: the add-on stays active until its period ends and is not renewed. A
  suspended or cancelled subscription, a scheduled downgrade taking effect, or a move to
  Free renews nothing. A pack removed from `BILLING_ADDON_PRICES` is not renewed (one
  notification). Add-ons bought before recurring add-ons shipped end with their period.

## Per-workspace overrides

A platform super admin (console permission `entitlements`) can lock or unlock any feature and
change any limit for one workspace (`account_entitlement_overrides`, migration
`20261227000000_entitlement_overrides`). `getEntitlements` applies an unexpired override after
the plan, in its one query (`billing_entitlement_override()`, scoped to the transaction's
workspace): an overridden feature wins over the plan; an overridden limit replaces the plan's
limit (a JSON `null` = unlimited), and add-ons still add to a finite value; a key without an
override follows the plan. An override with an end date stops applying when it passes (read
time). The downgrade archive evaluates the same effective limits. A change of an effective limit
queues it (`billing.enforce_plan_limits`, in the same transaction as the change; the worker runs it
within seconds: lowered archives the excess, never deletes; raised or removed restores). A limit
override with an end date also queues one run 5 seconds after that date (dedupe key
`platform-override-expiry:<account>:<end>`), so the plan's limits are applied when it lapses:
items a lowering override archived are restored while the plan has room, and items over a plan
limit that the override had allowed are archived. Nothing is deleted either way. Settings → Plan & usage marks overridden rows "Adjusted by Bodhinox for
this workspace".

- `GET /api/platform/tenants/:id/entitlements` (permission `read`): `{ plan: { id, name, version },
  features: [{ key, plan, override, effective }], limits: [{ key, plan, addon, override?, effective,
  used }], override: { reason, setByEmail, updatedAt, expiresAt } | null }`. A limit's `override`
  is absent for none and `null` for unlimited; per-row overrides show the stored value even when
  expired (then `effective` ignores it).
- `PUT` (permission `entitlements`, super_admin only; CSRF, MFA-recent): `{ features: { key: boolean },
  limits: { key: integer >= 0 | null }, expiresAt: ISO | null, reason }` replaces the whole set
  (two empty objects remove it). `crm_platform_set_entitlement_overrides` checks keys against
  `crm_plan_feature_keys()` / `crm_plan_limit_keys()` (400 `invalid_entitlement_override`), the end
  date (future, within 10 years: 400 `invalid_override_expiry`) and the reason (3..500), and writes
  `entitlements.admin_changed` to the platform trail and the workspace's audit log (before/after
  overrides, the reason) in the same call. Answers the GET shape plus `archiveQueued` (true when an
  effective limit changed and the clean-up was queued); `archived` is always `null` and
  `archiveFailed` always `false` (kept for older clients).

The other console actions that change which limits apply queue the same job in their own
transaction and never archive in the request: a manual subscription change whose effective plan
changes (`archiveQueued` in the answer), moving subscribers to a plan version (`archiveQueued`, one
job per moved workspace that is not suspended), and publishing a plan version that lowers
`segments`, `lists`, `active_flows` or `active_automations` (one job per workspace on the plan's
live row, suspended ones skipped). A workspace never gets a second immediate job while one is
still pending; running the job twice changes nothing.

## Where each limit is enforced

Every gate resolves the plan limit first. An unlimited limit returns at once, with no
lock and no count, so workspaces without a subscription stay on the old path. For a
finite limit the gate takes a per-workspace advisory lock, counts, and refuses with 402
`plan_limit` in the same transaction as the write.

| Key | Where it is checked | Notes |
|---|---|---|
| `seats` | `POST /api/account/invitations` (`requireSeatRoom`, insert in the same transaction) | members plus open invitations |
| `active_automations` | `activateWithLoopLock` (`src/lib/automations/activation-lock.ts`), under the per-account activation lock | an active automation is never refused or turned off; a new automation refused by the cap is removed, as for a loop; an edited one keeps its saved changes and stays inactive |
| `active_flows` | `publishFlow`; `moveToDraft` and `PUT /api/flows/:id` adding test numbers or usernames, under `lockAccountPublishing` | testing drafts count (test numbers or test usernames), also in the downgrade archive and the usage meter |
| `contacts` | contact form (`src/lib/repositories/crm.ts`), CSV import (`src/lib/contacts/import.ts`), `POST /api/v1/contacts` | inbound-created contacts (WhatsApp, Instagram, storefront, booking, webhooks, sends to a number) are never refused and may exceed the limit; an import batch counts every new number it adds, and a refused batch stops the import |
| `integrations` | first connection of Razorpay (commerce), Shopify, WooCommerce, Zoom, Shiprocket, Meta Ads | reconnecting, replacing keys or swapping the store never checks |
| `ai_messages`, `ai_tokens_monthly` | `reserveAi` before every provider call (auto-reply, flow AI step, Instagram comment replies, assistant tasks, inbox draft, playground, campaign assistant, flow generator, template, product and ad writers, goal extraction, intent matching, voice note transcripts) | see Metering. When the credits run out an auto-reply hands the chat to the team (an internal note; the conversation's bot is paused), the flow AI step leaves by its handoff port, Instagram comment replies are skipped; flows and manual replies keep working |
| `knowledge_base_bytes` | `requireKnowledgeRoom` (`src/lib/billing/limits.ts`) in the transaction that adds a source (`createSource`, `createFileSource`, `POST /api/ai/knowledge`) or grows its text (`updateSourceContent`, `PATCH /api/ai/knowledge/:id`) | shrinking always saves and existing sources are always kept. Website and sitemap crawls are also checked page by page as they store text (the growth of each new or changed page, with the source's `byte_size` following in the same transaction); a page that does not fit ends the run with the source marked `storage_limit` (shown with an upgrade link), keeping every page already stored, and sends the 100% notice; a re-crawl after an upgrade or after freeing space carries on. Deleting a document (`DELETE /api/ai/knowledge/:id`) or a source frees its bytes in the same transaction. Answers promoted from unanswered questions are not gated. Browsers cannot write `ai_knowledge_documents` through the data API |
| workspace `monthly_token_cap` | `reserveAi` with `workspaceCap` (assistant tasks only: summaries, suggested replies, assessments, insights) and the `requireAiBudget` pre-check | auto-replies, flow AI replies, Draft, the playground and the generators are counted in `ai_tokens` but never stopped by it |
| `storage_bytes`, `whatsapp_numbers`, `segments`, `lists`, `appointment_staff`, `instagram_accounts` | unchanged since Phase 8, now through `gateLimit` / `gateWithinLimit` so a refusal records the 100% notice | |
| `campaign_recipients` | unchanged since Phase 8 | a per-campaign size, so it sends no usage notice |
| `knowledge_sources` | `requireKnowledgeSourceRoom` (`src/lib/billing/limits.ts`) inside `assertRoom` (`src/lib/ai/knowledge-sources.ts`), in the transaction that inserts the source (`createSource`, `createFileSource`) | the count runs under the `knowledge_sources` advisory lock held to the end of the transaction, so parallel adds cannot both take the last place; the fixed ceiling (1,000, `limit_reached` 409) is checked under the same lock on every plan. Re-crawls, edits and deletes never check |
| `knowledge_file_bytes` | `knowledgeFileLimit` (`src/lib/billing/limits.ts`) in `POST /api/ai/knowledge/upload`, before the body is read: the body read is bounded by the plan's size | over the plan's size: 402 with the plan's size ("The Starter plan allows knowledge files up to 5 MB. Upgrade for larger files."); over the 50 MB ceiling: 413 `too_large`. A per-file size, so it sends no usage notice and has no meter |
| `ai_context_tokens` | `aiContextTokens` read by the prompt builder's callers | never refuses; see Context budget above |
| `web_widgets` | `requireItemRoom` (`src/lib/billing/limits.ts`, `ITEM_COUNTS.web_widgets`) in `createWidget` (`src/lib/webchat/widgets.ts`), in the transaction that inserts the widget | counted under the limit's transaction lock, so two creates at the limit yield one; a deleted widget frees its slot. Existing widgets over a lowered limit are kept; nothing is archived on a downgrade |
| `sequences`, `pipelines`, `appointment_locations`, `custom_fields`, `whatsapp_forms`, `products`, `ai_agents` | `requireItemRoom` (`src/lib/billing/limits.ts`, counted by `countItems`) in the transaction that inserts: `createSequence`; a member's pipeline insert through the data API (`executeInTransaction`); `createLocation` and restoring an archived location; `createCustomField` and a member's custom-field insert through the data API; `createForm` and `duplicateForm`; `upsertProduct` (new product), `duplicateProduct`, restoring an archived product and `importFromMeta`; `createAgent` (and `duplicateAgent`) | existing items over a lowered limit are kept; nothing is archived for these keys on a downgrade. Product imports: the inline CSV import is refused whole (402); a queued CSV import or a Shopify/WooCommerce import stops at the refused chunk or page with `plan_limit` (what was already applied stays) |
| `messages_monthly`, `monthly_active_contacts` | `requireCampaignSendRoom` (`src/lib/billing/limits.ts`) where recipients are committed: campaign creation (`src/lib/broadcasts/create-campaign.ts`), API campaigns (`src/lib/whatsapp/broadcast-core.ts`, `src/lib/broadcasts/api-campaign.ts`) and each scheduled-automation occurrence that sends (`src/lib/jobs/scheduled-audience.ts`) | `messages_monthly`: sent + queued + this campaign may not pass the limit; `monthly_active_contacts`: refused once the month has reached the limit. A refused scheduled automation is turned off with the reason logged (as for `campaign_recipients`). Manual replies, bot replies and inbound are never gated |

A unit test (`src/lib/billing/limits-policy.test.ts`) fails when a limit that is not
`soft` or `per_reply` has no gate in the server code.

## Warnings

When a finite limit reaches 80% and 100%, owners and admins get one `billing`
notification (and the billing email) per limit, period and threshold. Unlimited keys
never warn, so nothing fires for workspaces without a finite limit. Reaching 100% at
once sends only the 100% notice. AI limits are checked when usage settles, and a plan
refusal in `reserveAi` / `requireAiBudget` records the 100% notice (the workspace's own cap
sends none). Every count gate (`gateLimit`, `gateWithinLimit`, so `requireItemRoom` and
the named gates too) sends the 80% notice when it lets an addition through that reaches
80% (from the count it already took; reaching exactly 100% that way still sends only the
80% one) and the 100% notice when it refuses. A limit under 5 (one number, three seats) sends no 80% notice.
AI credits warn against the plan's credits plus the unspent credits of live packs, in
whole credits.

`messages_monthly` counts outbound messages (agent and bot) since the 1st of the IST
month, read live from `messages` and cached for 10 minutes per process, for the meter.
The campaign gate counts uncached and adds campaign recipients still queued.

### Usage alerts sweep

The write-path notices above fire only when something is added or refused. The worker also
checks usage on a timer (`billing.usage_alerts`, every 3 hours; `src/lib/billing/usage-alerts.ts`),
so a workspace that drifts past 80% or 100% (messages, AI credits, storage, or a limit lowered
by an override) is told too. Only workspaces with at least one finite limit above 0
(`crm_accounts_with_finite_limits()`, demo workspaces excluded) get a job, one per workspace per
window (dedupe key), and each job reads that workspace only, inside `withTenant`.

- Owners and admins get one `usage_limit` notification (type `billing`, linking to Settings →
  Plan & usage) per limit, threshold and period. In-app, email digest and push follow each
  person's notification preference "Plan limits"; when both thresholds are new, only 100% is sent.
- Monthly limits (`messages_monthly`, `ai_messages`, ...) use the IST month as the period, so each
  threshold fires at most once a month. Other limits (contacts, seats, storage, ...) use one
  standing period: the alert re-arms only after usage drops below the threshold (`cleared_at`)
  and fires again when it rises past it.
- State is in `usage_alerts` (worker role only, own workspace rows). A threshold the write path
  already told this month is not told again, and the sweep records its notice in `usage_notices`
  so the write path stays quiet too. A limit that becomes unlimited clears its rows.
- A cap under 5 sends no 80% alert, as above.

**Editable levels and recipients (v1.3-e, `USAGE_ALERT_SETTINGS_ENABLED`, off by default).** With the switch on,
admins edit them in Settings → Plan & usage → Usage alerts (`/api/account/alert-settings/usage`, stored on
`workspace_alert_settings`; one list for every plan limit). With it off, everything above is unchanged and the
settings are not read.

- Levels: 80, 90 and 100 until saved; at most 4, whole numbers from 10, and 100 is always one of them. A cap
  under 5 still alerts at 100 only.
- The sweep fires every level. The write-path notice and its billing email stay at 80 and 100, and skip 80 when
  the workspace removed it. `usage_notices` holds 80 and 100 only; other levels live in `usage_alerts`.
- A level below one the workspace was already told about is recorded without an alert, so turning the switch on
  or adding a level never announces old news. A level that is removed (or no longer used because
  the switch went off) stays recorded while usage is that high, so bringing it back announces nothing twice. For a
  standing limit its row clears once usage drops below it; a monthly one ends with the month.
- Recipients: every owner and admin, or a chosen list of them (up to 20). The list is checked when saved and again
  when an alert goes out; someone removed or no longer an admin is skipped, and when nobody on it is left, every
  owner and admin is told. It applies to the in-app notifications of both paths (and the email digest and push
  that follow them), not to the billing email.

### Estimated WhatsApp charges alert

Same switch and card. Meta gives no balance, so this is **not** a balance alert: it warns when Meta's own daily
figures for this IST month (`whatsapp_message_costs`, one currency) reach an amount the admin sets. It is an
estimate that can be a day late, and Meta bills the workspace directly.

- Checked on the worker right after the daily `whatsapp.message_cost_sync`, for every plan (also unlimited ones).
- One `usage_limit` notification per month and amount, to the same recipients. The month is marked in
  `spend_alert_notified_period` in the same transaction, so a retried job or two runs at once alert once. Changing
  the amount can alert again in the same month, never about the month before.
- The server stamps the currency: the one with the largest total in Meta's figures over the last 35
  days (amounts are not converted). It stays until the amount is removed and set again, and only charges in that
  currency are counted. Before Meta has reported any
  charge an amount cannot be saved (`no_cost_data`).
- On the first two days of a month (India time) the month before is checked too, because Meta reports its last day
  after it ended. That month has its own mark (`spend_alert_prior_period`), so each month alerts at most once and
  neither blocks the other. Charges that arrive later than that are not checked.

The console **Overview** shows "Near a limit" (`GET /api/platform/near-limits`, every console role,
`crm_platform_near_limits`): workspace, limit, used and cap from the latest sweep, highest
threshold first, at most 100 rows; a workspace below 80% (its own lower level) is left out. No other usage or customer data.

## Metering

AI usage is metered once per source event (an inbound message, a flow step, an assistant
task, or one API request): a replay of the same event never meters twice, even if the
provider is called again after a crash. A reservation is taken before the provider call
and stops counting by itself after 15 minutes; a crash between the provider call and
settling therefore under-meters (absorbed by the platform), never over-charges.

- Source keys: an inbound message (`inbound:<message id>`), a flow AI turn (its outbound
  intent key), an assistant task (`task:<job id>` for the assessment job, `insight:<run
  id>` for insight runs, otherwise a fresh id per call), a route request (`req:<uuid>`; a
  corrective retry inside the request reuses it and is charged once).
- AI credits are metered in quarter credits (usage metric `ai_credit_quarters`), so nothing
  is fractional. Every call site is classified in `AI_CALL_CREDIT` (`src/lib/ai/credits.ts`):
  a **reply** (text an AI agent sends to a customer: auto-reply, the flow AI step, an
  Instagram comment reply, a playground turn) is 1 credit; a **helper** action (assistant
  tasks such as summaries, suggested replies, assessments, insights, labels and
  translations; the inbox Draft; goal extraction; intent matching; the template, flow,
  campaign, product and ad writers) is a quarter credit. The meter shows credits with one
  decimal at most. Months metered before credits were copied over at 4 quarters per AI
  message (every one was a reply).
- `billing_reserve_ai_credits` holds the call's quarters against max(used, plan) plus the
  unspent quarters of live packs, under the ledger's per-workspace lock, so two calls
  cannot both spend the last credit; `billing_settle_ai_credits` settles once and draws
  only the part past the plan's monthly quarters from the packs.
- **Whose key (managed AI PR 5).** `ai_configs.key_mode` is `managed` (Bodhinox AI, the
  platform chat key; the default for new workspaces and for any save without a usable key) or
  `own` (the workspace's provider and key; every workspace that existed before the change).
  A call on the workspace's own key (`key_source = 'workspace'`) holds and charges **0 AI
  credits** and is not refused for credits, but its tokens are still counted (`ai_tokens`,
  the usage view) and the reply safety caps (per-conversation maximum, rate limit, a finite
  `ai_tokens_monthly`) still apply. Bodhinox AI and the Gemini server key charge credits as
  above (reply 1, helper a quarter), held once per source event. Bodhinox AI needs a plan
  with the AI assistant. A failing platform chat key hands the chat to a person and never
  falls back to another model or the workspace's key; a failing own key hands off and never
  falls back to the platform key.
- After the call the actual tokens are settled once and the `ai_usage_log` row is
  written. A timeout or 5xx settles the prompt estimate (characters / 4) and no AI
  credits; any other failure releases the hold.
- Unlimited workspaces reserve nothing: usage is recorded once per source event after the
  call. Playground turns count their tokens but write no `ai_usage_log` row.
- **Cost (platform-only).** Each `ai_usage_log` row stores whose key actually ran the call
  (`key_source`: `platform` for a Bodhinox key, that is Bodhinox AI or the Gemini server key;
  `workspace` for the workspace's own key) and what the call cost: `cost_micro_usd` from the price in effect at the
  time of the call (`platform_ai_model_prices`, integer micro-USD per million tokens, latest
  `effective_from` at or before the call), with the input and output price snapshotted. History
  is never recomputed when prices change. A model with no price stores NULL cost (never a
  guess). Workspaces never see money: the app role cannot read the cost columns or the price
  table, and `GET /api/ai/usage` returns credits and tokens only.
  The platform console reads cost on **Platform → AI usage and cost** and sets prices on **AI
  prices** (super admins; Billing reads), through `crm_platform_ai_*` functions only the console
  role can call (managed AI PR 6).
- A replayed source event writes its `ai_usage_log` rows once (`source_key`, `log_seq`), as it
  meters once. Writing the row never fails the reply: a failed settle or insert is logged
  (`usage_settle_failed`, `log_insert_failed`, `price_load_failed`) and the reply goes on.
- **Knowledge embeddings** (indexing a document and embedding a search query) write one
  `ai_usage_log` row each, mode `embedding`, with its cost. They are never charged in AI credits
  and never counted in the workspace's AI tokens (`ai_tokens`, the token budget card and the
  analytics AI tokens leave them out). They run on the platform's embedding settings
  (Platform → AI keys, or the `PLATFORM_AI_EMBEDDING_*` variables; `key_source = 'platform'`),
  whether or not the workspace has switched its own AI on. Workspaces no longer enter an
  embeddings key. During the move only, while the platform has no embedding key, a workspace
  that saved its own key earlier keeps using it (`key_source = 'workspace'`). A platform key
  that fails never falls back to a workspace key: indexing keeps the text and search uses
  keywords, with no error shown to the customer.
- **Usage view** (AI → Activity → Usage, admins): this billing month's credits used of the plan
  plus packs, tokens used of the cap, calls and tokens by feature (replies = mode `auto_reply`,
  knowledge = `embedding`, helpers = everything else), by day and by model, which key the AI
  runs on, and a CSV download (`GET /api/ai/usage?format=csv`, ids and numbers only).

Voice note transcripts (v1.5-a, site `transcription`) cost a quarter credit each, also when nothing was said, and always run on
Bodhinox's key (`key_source` `platform`), also for a workspace with its own chat key. A retry of the same request is charged once.
Their cost in money is logged as unknown (`cost_micro_usd` NULL) until a token price is added for the model; OpenAI may bill by the minute.

### AI limits per team member (backlog 367, `MEMBER_AI_LIMITS_ENABLED`, off by default)

An own limit of the workspace, not of the plan: AI tokens per India-time month for one member
(`ai_member_limits`), or one number for every member without an own one
(`ai_workspace_settings.member_monthly_tokens`). None = no limit. Set in Settings → AI usage by owners and admins.

- Unit: AI tokens, like the workspace's own cap. Credits do not count on the workspace's own key, tokens always do.
- `reserveAi` gets `memberId` only when a member asked for the call. For a member who has a limit it holds the tokens
  first, also on an unlimited plan, and compares under the ledger's lock, so parallel calls cannot pass the limit together. The plan's
  and the workspace's limits are checked first and are unchanged.
- Counted: the member's settled entries of the month plus their live holds (`usage_events.requested_by`).
- Over it: `AiMemberLimitError` (402), before the provider is called, without a usage notice. The text
  is in the member's language, with `code: 'member_limit'`.
- A transcript a member asks for counts for them (`requested_by` of the transcript row), one made by itself counts for
  nobody. A transcript and a refresh of a chat's assessment are refused before they are queued (402), so a refused
  transcript uses up none of its 5 requests. If only the job finds the limit reached, the transcript fails with
  `member_limit` and the present assessment stays.
- The smallest limit is 100,000 tokens (`MIN_MONTHLY_TOKEN_LIMIT`), on the screen and on the server.
- Automatic work has no member: it is not counted for anyone and never held back by a member's limit.
- `usage_events` and `ai_usage_log` record who asked also while the switch is off, in a transaction of its own after the
  call is settled; if that fails, only the log line `member_record_failed` is written.
- A removed member's limit goes with the membership; their entries stay as history (ledger 13 months, log 400 days).

## Expiry, cancellation and suspension

- A no-card trial (a new workspace's Growth trial) ends without deleting anything: owners
  and admins are told 3 days before and at the end; 3 days after the end the workspace
  goes to a 7-day grace, then is suspended (the free plan, outbound sending paused) until a
  plan is chosen. Choosing a plan charges at once (no second trial at the provider).
  A platform admin with the `subscriptions` permission can extend such a trial by 7 or 14
  days with a reason (from its end, or from now if it already ended; audited like any manual
  subscription change). A trial billed by the payment provider is not extended this way.
- Billing intervals are monthly, quarterly and yearly. Moving the same plan to a longer
  interval (or to a higher plan) takes effect at once; anything else at the period end.
- When a paid plan ends or is cancelled, the workspace drops to `free` at the end of the
  paid period. What no longer fits (segments, lists, flows, automations) is archived,
  never deleted; an owner can choose what to keep. Other items stay but no more can be
  added until usage is under the limit.
- A billing suspension (unpaid after grace) or an admin suspension pauses sending.
  Inbound messages, opt-outs (STOP), delivery receipts, payment webhooks and
  reconciliation keep working in every plan and state.
- Nothing is ever deleted automatically. A workspace deletion request has a 30-day grace
  period and is listed in the platform console as "purge due" afterwards; the purge
  itself is not automated.
