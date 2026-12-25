# Automatic WhatsApp message to people who fill in a lead form

Date: 2026-12-22. Design: Opus 5.6 (System B). Build: System A (database, server), then System B (screens). Status: **plan only, nothing built, waiting for the owner's yes.**

## Read this first (handover)

- **The Ads work this plan stands on is not on GitHub yet.** It is on the local branch `ui/overhaul-shell-cleanup` of System B. `origin/main` has the older versions of `src/lib/meta-ads/{leads,create,graph}.ts` and the Ads screens, and does not have `src/components/ads/step-panes.tsx`. Start after that branch is merged, or expect conflicts in those files.
- Line numbers below are from that branch. Find things by function name.
- The newest migration seen on `origin/main` on 2026-12-22 is `20270308400200`. Use later timestamps and check again before merging.
- **Two Meta approvals are needed before this can really send.** Reading real leads (`ADS-04`, `approval-blocked` in `src/lib/release/requirement-status.ts`), and creating forms in the app (`ads_management`, behind `META_ADS_MANAGE_ENABLED`; `createPageLeadForm` refuses without it). Only forms made in the app can send (decision 4), so one approval alone is not enough. Everything can be built and tested with fakes before that.

## Goal

1. Someone fills in a lead form and ticks "yes, message me on WhatsApp". They get one approved WhatsApp template within a minute or so.
2. An admin turns this on for one form, in one small window.
3. The workspace can see for each lead: sent, not sent and why, or needs a check.

Not in this plan: message series, sending to old leads, quiet hours, and starting rules or flows from a lead (see "Later").

## Smaller option

Meta's own **"Chat on WhatsApp" button** on the form's thank-you page (`thank_you_page.button_type = WHATSAPP`). The person taps it and writes first, so it needs no template, no permission record and no database change. It is Part A here and can ship alone, once Meta has approved creating forms in the app. The weakness: people who do not tap it get nothing.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | **No tick, no message**, for every template category. The tick must be on this form. | WhatsApp's policy asks for the person's number **and** their permission. No Meta page says that filling in a form is permission. |
| 1a | **The tick allows this form's one message and nothing else.** It does not opt the contact in: `contacts.opted_in_at` is not touched. | The person typed the phone number and nobody checked it, so it can be someone else's. Website chat follows the same rule (`src/lib/webchat/prechat-submit.ts`). An opt-in on the contact would also unlock offers and win-back messages to that number. |
| 2 | The tick box is optional and starts unticked. | A forced or pre-ticked box is not a real yes. Meta's `is_required` defaults to `true`, so send `false` explicitly. |
| 3 | **STOP wins.** A tick never clears an earlier opt-out or a block. | The same rule as incoming webhook links. |
| 4 | Only forms made in Bodhinox with this box can send. | For other forms we do not know the wording the person agreed to. The app also cannot edit a form after it is made, so today's forms need a new copy. |
| 5 | A dedicated per-form send, copied from incoming webhook links, not a rule or flow trigger. | A new lead has no chat, so rules and flows send nothing to them today. Those engines also check only for an opt-out, not for a yes. |
| 6 | Each lead has its own saved send record. | `outbound_intents` rows that were accepted are deleted after 30 days, so they cannot be the lasting "already sent" guard. |
| 7 | Behind a new switch, `META_LEAD_FOLLOWUP_ENABLED`, off by default (web and worker), with an optional `META_LEAD_FOLLOWUP_ACCOUNTS` (comma-separated workspace ids) that limits it to those workspaces, like `KHAGA_SUPPORT_ACCOUNTS` (an existing exception to the "no flags for pilots" line in `docs/release/feature-flags.md`). Below, "the switch is on" means on for this workspace. | Some Meta answers below are unproven until a test lead is seen, and one test workspace goes first. |
| 8 | At most 500 of these messages per form per hour (a constant, the same number as the default for incoming webhook links). | A spammed form would otherwise send paid messages to strangers and hurt the number's quality rating. |

## What exists (reuse, do not rebuild)

- **Lead arrival:** `src/lib/meta-ads/leads.ts`. Page webhook → `meta.leadgen_fetch` → `storeFetchedLeadTx`, which locks the row, stops if it is already `fetched` or `erased`, and finds or creates the contact. The 15-minute backfill `meta.leads_sync` uses the same function and looks back 7 days on its first run.
- **The send to copy:** `src/lib/integrations/incoming-hooks/job.ts`: `planHookAction` (suspension, consent, template, number), `resolveConversationByPhone` (opens a chat when there is none), `botRepliesPaused`, then `dispatchOnce` around `engineSendTemplate`. An unclear result becomes `needs_review` and is never sent again by itself.
- **Consent:** `contacts.opted_out_at` and `blocked_at`, and the history table `contact_consent_events`, filled by triggers. This plan reads them and writes none of them.
- **Form creation:** `createPageLeadForm` in `src/lib/meta-ads/create.ts`, and `leadFormBody` in `graph.ts`.
- **Screens:** `lead-form-dialog.tsx`, `lead-forms-panel.tsx` (`AdsRow` takes a `badge` and `actions`), `leads-table.tsx` (the lead drawer). The template, number and variable fields in `src/components/settings/incoming-hooks-card.tsx`.

## Rules for every part (from CLAUDE.md, do not weaken)

- Every query runs inside `withTenant`; `account_id` is the boundary. The app role only reads the new tables, with one exception for the review list (B2); all other writes go through admin routes and jobs on the worker client.
- Additive migrations only. Each has `BEGIN; SET LOCAL lock_timeout = '5s'; ... COMMIT;` and locks at most one existing table. Run `node scripts/release/migration-checksums.cjs`.
- The job is queued in the same transaction as the lead. An unclear send is never repeated automatically.
- Mutations check the session, the admin role, origin and CSRF, and the rate limit.
- No names, phones, answers or message text in logs, job payloads or audit rows. Ids and reason codes only.
- Ads text goes in `messages/{en,es,hi,ko,pt}.json`.

## Check with Meta first (before the switch goes on)

These come from Meta's documentation or are guesses. Whoever holds the Meta app login (the owner, or System A for them) tries them with Meta's lead testing tool and writes the results here. They do not block building: the plan says how to treat each unknown answer. They do block switching on.

1. Does `custom_disclaimer_responses` list our box when it is **not** ticked, or leave it out? Either way nothing is sent.
2. Is `is_checked` `"1"`, `true` or something else? Meta's example shows `"1"` and `""`; a forum post shows `True`. Accept exactly `"1"`, `1`, `true` and `"true"` in any letter case; everything else is not a yes.
3. Does the same field come back on `{form}/leads`, which the backfill uses, and not only on `{lead}`?
4. Does the form creation call accept `custom_disclaimer` with our Page token, and what are the length limits?
5. Can a finished form's box or wording be changed in Ads Manager? If it can, decision 4 needs a check that the wording still matches.
6. **Partly answered from reading (2026-12-22), not tried.** `button_type: WHATSAPP` needs no phone number and opens the Page's primary linked WhatsApp number. The only source for this is an [unresolved Meta forum post](https://developers.facebook.com/community/threads/1862377094933219/): sending `business_phone_number` made a call button (`tel:`) without any error, adding `country_code` gave error 192, and there is no field to pick another linked number. [Meta's help page](https://www.facebook.com/business/help/314132612401196) says the Page must be linked to a WhatsApp Business account, not a personal one. On the first real form, check: it opens WhatsApp and not the dialer; which number it opens; whether Meta takes our `button_text`; and what Meta answers for a Page with no linked number.
7. Does `phone_otp_verification_type` work for our ad accounts? With it Meta checks that the phone number is really the person's. If it works, offer it beside the permission box, because it removes most wrong-number messages.

## Part A. "Chat on WhatsApp" button (System B, no migration)

- `parseLeadFormInput` and `leadFormBody`: a thank-you button choice of website, WhatsApp or none.
- `lead-form-dialog.tsx`, thank-you step: the same three choices, shown in the phone preview.
- No phone number is sent (check 6). The window says which number opens, and that chats reach the inbox only if that number is connected in Bodhinox. We do not check the link with Meta; if Meta refuses the form, the message says to check it.

**Status (2026-12-22): built, not verified.** The unit test for the three bodies is written but not run, and no real form has been made.

Done when: a unit test shows the exact body sent for each of the three choices, and one real form shows the button.

## Part B. Database (System A)

**B1. `meta_lead_form_settings`** (new): one row per form.

`id`, `account_id`, `form_id` (digits, as text), `consent_key`, `consent_text`, `enabled` (default false), `enabled_at`, `template_name`, `template_language`, `whatsapp_config_id`, `variables` (jsonb, at most 4 KB), `updated_by`, `created_at`, `updated_at`. Unique `(account_id, form_id)`.

- Keyed by Meta's form id, **not** by `meta_lead_forms.id`: a form just made in the app has no row there until the next sync.
- `consent_key` and `consent_text` are written once, when the form is made, and never changed. They are the proof of what the person agreed to.
- CHECK: `enabled` needs a `consent_key`, a template and `enabled_at`.

**B2. `meta_lead_sends`** (new): one row per lead, for good.

`id`, `account_id`, `lead_id`, `leadgen_id`, `form_id`, `contact_id`, `status` (`received`, `done`, `skipped`, `failed`, `needs_review`), `reason` (`^[a-z_]{1,40}$`), `reviewed_at`, `created_at`, `settled_at`. Unique `(account_id, leadgen_id)`. Indexes `(account_id, contact_id, created_at)` for the 24-hour check and `(account_id, form_id, created_at)` for the hourly limit.

- `contact_id` is a real foreign key (so a contact merge moves it) and is set to NULL when the contact is deleted. The row stays, so the lead can never be sent twice.
- **The review list writes this row as the app role**, not the worker (`resolveNeedsReview` uses `withTenant(ctx)`). Give `bodhinox_app` UPDATE on `status, reason, settled_at, reviewed_at` only, with an admin-only policy, like `admin_resolve` on `order_messages`. Without it every lead item in the review list fails and can never be cleared.

**B3. `meta_leads.whatsapp_consent boolean`** (new, nullable): true for ticked, false for not ticked, NULL when the form had no box or Meta gave no readable answer. NULL never counts as a yes.

For both new tables: FORCE RLS, tenant policies, explicit grants (app: SELECT, plus the exception in B2; worker: SELECT, INSERT, UPDATE), composite tenant foreign keys, `prisma/schema.prisma`, `prisma/schema-inventory.json` where the schema tests ask for it, a case in `rls-sweep.integration.test.ts`, and the table list in `cross-tenant.routes.integration.test.ts`.

Done when: migrations lint, the RLS sweep and the schema tests pass on the test database.

## Part C. Ask for permission and save the answer (System A)

1. **Create:** when the admin leaves the permission box on, send `custom_disclaimer` with one box: `{ key, text, is_required: false, is_checked_by_default: false }`. The text names the business and can be edited, for example "Yes, {business} can message me on WhatsApp about my request." If the template is an offer, the wording must also cover offers. The create request carries it as `permission: { text } | null` (text 1 to 300 characters until check 4 gives Meta's limit); `parseLeadFormInput` refuses it while the switch is off.
2. **Save:** `createPageLeadForm` writes the `meta_lead_form_settings` row after Meta answers, also on the path that finds the form again by name after an unclear answer. If this write is lost, the form simply never sends, which is the safe side. In the same step, upsert the form into `meta_lead_forms`: today a new form is only in the open page's memory until the next sync, so an admin who reloads could not find it to switch the message on.
3. **Read back:** ask Meta for `custom_disclaimer_responses` only for forms with a `consent_key`, whether the switch is on or off: such a form exists only because the switch was on once, and a tick not read then is lost, because a stored lead is never fetched again. Keep `LEAD_FIELDS` as it is for all other forms, so a refused field can never stop normal leads from arriving. If Meta refuses the field, fetch the lead again without it and leave the answer NULL.
4. **Store** `whatsapp_consent` on the lead, in the `storeFetchedLeadTx` transaction. Nothing on the contact changes (decision 1a). The proof of the yes is the lead's tick and time, and the form's fixed wording.

Done when tests show: ticked, unticked, missing and odd values; the contact's opt-in, opt-out and consent history are untouched; a refused field still stores the lead; a form without our box sends Meta exactly today's request.

## Part D. Send once (System A)

**Queue.** In `storeFetchedLeadTx`, after the lead is stored and only when **all** of these are true, insert the `meta_lead_sends` row and the `meta.lead_followup` job (`{ sendId }`) in the same transaction:

- the switch is on, and the form's setting is `enabled`;
- `lead_created_at` is known, is after `enabled_at`, and is less than 24 hours ago.

Do **not** use the existing `isNew`: it is true for any lead whose first fetch failed, however old. The unique key on `(account_id, leadgen_id)` with `ON CONFLICT DO NOTHING` makes a repeated webhook harmless. Give the job the lane key `lead-followup:<contactId>`, so two forms from one person run one after the other. **A lead with no contact** (no usable phone) gets its row as `skipped` / `no_phone` straight away and **no job**: otherwise every such lead of every workspace would share the lane `lead-followup:null`.

**Job**, new file `src/lib/meta-ads/lead-followup.ts`, with a case in `handleMetaAdsJob`. Same order as `runReceipt`:

1. `done`, `skipped` and `failed` are settled → stop. `received` and `needs_review` are still open, as in the hooks job. An `outbound_intents` row exists for `lead:<sendId>` → it decides: accepted is `done`, failed is `failed`, anything else is `needs_review`.
2. Read everything again now, and settle with a reason if something is wrong: `switched_off`, `form_disabled`, `plan_locked` (`meta_ads`), `workspace_suspended`, `lead_deleted` (the lead is `erased` or the row's contact is gone; this must stop **before** step 3, which would create the contact again), `lead_too_old`, `no_phone`, `contact_blocked`, `contact_opted_out`, `no_consent`, `recently_messaged`, `hourly_limit`, `template_not_found`, `template_refused`, `number_unavailable`.
   - `no_consent` means `meta_leads.whatsapp_consent` is not true, **or** `contact_consent_events` has a WhatsApp opt-out newer than `lead_created_at`. The second half catches one rare case: the person sends STOP, a teammate clears it, and the older tick would otherwise still count.
   - `form_disabled` also covers a lead older than the current `enabled_at`: the form was switched off and on again while the job waited. Not when `reviewed_at` is set.
   - `recently_messaged` means: **another** send row (not this one) for the same contact, from the last 24 hours, whose message went out or may have: status `done` or `needs_review`, or an `outbound_intents` row for `lead:<its id>` that is `accepted`, `dispatching` or `unknown`. A plain waiting row does not count, or two forms would block each other.
   - `hourly_limit` means 500 rows of this form already went out, or may have, in the last hour (the same test as above, by form). The lead is skipped, not delayed.
   - When `reviewed_at` is set, skip `lead_too_old` and `recently_messaged`: an admin asked for this send. All the other checks still apply, STOP and block above all.
3. Open the chat with `resolveConversationByPhone`, then check `bot_paused`.
4. `dispatchOnce(accountId, 'lead:<sendId>', ...)` around `engineSendTemplate`.
5. Settle: `done`, `failed` (`provider_rejected`), or `needs_review` (`outcome_unknown`).

The plan check belongs inside the job, not in `PLAN_GATED_META_JOBS`: that list ends a job silently and would leave the row on "received" for good. On the last attempt, a row with no intent becomes `failed` / `internal_error`, as the hooks job does.

**Shared code.** `planHookAction` is close, but it lets a non-marketing template go without a yes. Move its template and number checks into one shared function that both jobs call, and keep the two consent rules apart. Do not add an option to loosen or tighten the hooks rule.

**Template values.** In order: the contact's name, a form answer by question key, or fixed text. An empty value is sent as "-", as hooks do.

**Needs review.** Add `lead` as a kind in `src/lib/needs-review/review.ts` (it would show as "other"). The two answers do different things:

- **"Was sent"** settles the row as `done`.
- **"Send again"** puts the row back to `received`, clears `reason` and `settled_at`, and sets `reviewed_at`. The list already frees the intent key and queues the job again. If the old job is gone (finished jobs are deleted after 30 days, failed ones after 90) nothing can be queued: settle the row as `failed` / `job_expired` instead, so it does not wait for good. If the row were settled here, or the 24-hour age check still applied, the button would send nothing.

**Clean-up.** `contact-erasure.ts` clears `whatsapp_consent` where it clears `meta_leads`, and clears `contact_id` on the send rows. `deleteLead` clears `whatsapp_consent` and keeps `contact_id`, which the 24-hour check still needs. Send rows hold no personal text, so no retention step; they go with the workspace. The new tables stay out of the workspace export, like `meta_leads`.

Done when tests show: one message for one lead after a repeated webhook, a backfill overlap, a worker crash before and after the send, and an intent deleted by the 30-day clean-up; "send again" sends exactly once, also 25 hours later, and still refuses after a STOP; "send again" with the old job deleted ends as `failed`; a tick older than a cleared STOP sends nothing; message 501 in an hour is skipped; "was sent" sends nothing; a lead deleted while its job waits creates no contact; no message for each reason above; nothing crosses workspaces.

**Accepted:** a worker that dies on its very last attempt runs no more code, so its row can stay on `received` (the hooks job has the same gap). No clean-up job for this; Part E reports it as `needs_check` and the drawer says "Needs a check: look in the chat".

**Accepted:** if two contacts are merged in the seconds while both have a waiting job, both messages can go out. The person ticked yes twice, so the merge function is left alone.

## Part E. Routes (System A)

`GET` and `PUT /api/meta-ads/leadforms/[formId]/followup`. `GET` for admins; `PUT` for admins with origin and CSRF, a rate limit, the plan check, and an audit row (`meta_ads.lead_followup_update`, ids only). Refuse to switch on when the form has no permission box, the template is not approved or cannot be sent automatically, or the number is not usable. Set `enabled_at` to now each time it goes from off to on, so older leads never get a message. `GET` also returns the form's question keys and labels, for the template's blanks.

Three existing answers need more fields:

- `GET /api/meta-ads/status`: `followupEnabled`, so the screens know the new switch.
- `GET /api/meta-ads/leads/forms`: `followupOn` and `asksPermission` for each form, joined in `listLeadFormOptions`, instead of one request per form.
- The leads list: `followupStatus` and `followupReason`. A `received` row older than one hour is reported as `needs_check`. Not `status`: the leads table and the CSV already use that name for the fetch status.

Done when tests show: each refusal above, a member who is not an admin is refused, a second workspace cannot read or change the setting, `enabled_at` moves only on off to on, and the leads table and CSV are unchanged for forms without the feature.

## Part F. Screens (System B, after E)

- **Ads › Forms:** each form shows "WhatsApp message on" or nothing, and one action, **WhatsApp message**. It opens a small window: a switch, the template with its preview, the number (only when there is more than one), and the template's blanks, each filled from the contact's name, a form answer or fixed text. **Save** is the one main button. The hooks card's fields are written inside that card and take webhook paths, so the blanks need their own small picker.
- **A form without the box:** the window says "This form doesn't ask for WhatsApp permission. Add a new form that does." with an **Add form** button. When forms cannot be created here (ad management is off), show the reason instead of the button. No dead switch.
- **Add lead form, privacy step:** "Ask for WhatsApp permission", on by default, with the wording in an editable field and the unticked box in the phone preview. Only shown while `followupEnabled` is true, in both places that open this window (the Forms page and Add ad).
- **Lead drawer:** one line, for example "WhatsApp message sent", "Not sent: they didn't tick the box" or "Needs a check", with a link to the review list for admins only (others cannot open it). Every reason code has its own plain sentence.
- **Text:** `Ads.leads.notOptedIn` stays true. Add one sentence in the same five languages: "A tick on the form allows that form's one message only."
- Follow the UI checklist: no scrolling at 620px tall, works at 320px, one focus ring, text at least 12px.

Done when: the window is checked in the browser with a form with and without the box, with ad management off, with one and two numbers, in light, dark and right-to-left, at 320px and 620px tall; type check and lint are clean.

## Documents to change when it is built, not before

The header in `leads.ts` ("never opted in" stays true; name the one message); the **Consent** and **Erasure** bullets in `docs/deployment/railway.md`; `docs/release/feature-flags.md` and `.env.example`; the "not built" line in `docs/architecture/bodhinox-functionality.md`; `docs/runbooks/data-requests.md`.

## Order and size

| Step | Who | Needs | Migration |
|---|---|---|---|
| 0. The seven Meta checks | Meta app login holder | both approvals, or a test Page | no |
| A. Chat on WhatsApp button (built, not verified) | System B | check 6 on a real form | no |
| B. Database | System A | Ads branch merged | yes |
| C. Permission box and answer | System A | B | no |
| D. Send once | System A | C | no |
| E. Route | System A | B | no |
| F. Screens | System B | E | no |

B is one pull request, C to E one or two, F one. Before the switch goes on: the seven checks, both Meta approvals, and `META_ADS_MANAGE_ENABLED`. Then switch it on for one test workspace first (`META_LEAD_FOLLOWUP_ACCOUNTS`), with one form and one lead, and look at the chat and the lead drawer before anyone else gets it.

**Going back:** unset `META_LEAD_FOLLOWUP_ENABLED` on web and worker. Leads keep arriving, waiting jobs settle as `switched_off`, and ticks on forms already made are still saved, so no answer is lost.

## Risks to know

- **Wrong numbers.** People mistype, or type someone else's number, so a stranger can get one message. That is why the tick covers one message only (1a), and why check 7 matters. The first message should say which business it is and why it came.
- **Cost:** Meta charges for each delivered template.
- **Offers may not arrive.** Meta limits marketing templates per person (error 131049) and does not deliver them to US numbers. A plain "we got your request" template is the better first message. Meta decides the category, so read it from the template each time.
- **Numbers without a country code** get no contact today (`parseInternationalPhone` needs a `+`), so they get no message. The drawer says so.
- **Local law** differs by country. The wording of the box should be read by someone who knows it before launch.

## Later, only if asked

- A `lead.created` event for rules, flows and outbound webhooks. It must carry the consent answer and must not send a second message to a lead this plan already messaged. It needs the flow trigger CHECK migration and a chat opened first.
- Forms made in Ads Manager, once the admin can point at the box that means "yes".
- Counting the person as opted in once they **reply** on WhatsApp, which proves the number is theirs.
- A second message when there is no reply.
