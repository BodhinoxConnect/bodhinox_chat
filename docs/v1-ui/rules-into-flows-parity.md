# Rules into Flows: parity table (V1 P3 row 10, step 0)

Every Rule trigger, step and setting (`src/types/index.ts` AutomationTriggerType / AutomationStepType, `src/lib/automations/*`) mapped to the Flow trigger, step or setting that covers it today, on WhatsApp (WA) and Instagram (IG). Sources: `src/lib/channels/capabilities.ts` (`FLOW_TRIGGER_CHANNELS`, node channels), `src/lib/flows/types.ts`, `src/lib/flows/engine*`, `src/lib/automations/engine.ts`, `src/lib/events`.

"10a" marks a gap closed by the engine PR (`feat/v1-p3-rules-into-flows`, behind `AUTOMATION_RULES_INTO_FLOWS_ENABLED`). No gap is left open; the one deliberate limit (no wait inside an event flow) is listed at the end. Rules keep running exactly as before: nothing is converted or deleted.

## Triggers

| Rule trigger | Flow trigger (WA) | Flow trigger (IG) | Notes |
|---|---|---|---|
| `new_message_received` | `message_received` (10a) | `message_received` (10a) | Every inbound message, as an event run next to whatever chat run takes it (a waiting run, a keyword flow), at most once per 30 s per contact and flow. One job per conversation and message id, so a retried inbound job queues nothing new. Event flows send and end. |
| `first_inbound_message` | `first_inbound_message` | `first_inbound_message` | Same meaning. |
| `keyword_match` (contains / exact / starts with) | `keyword` (exact, contains, starts with, regex, not contains, intent) | `keyword` | Flows have more match types. |
| `new_contact_created` | `contact_created` | `contact_created` | |
| `conversation_assigned` | `conversation_assigned` (10a) | `conversation_assigned` (10a) | The rule fires only from the manual engine route; the flow trigger fires on every assignment (database trigger), optional "only to this member" (`agent_id`). A bulk inbox assignment starts nothing. |
| `tag_added` | `tag_added` | `tag_added` | |
| `tag_removed` | `tag_removed` (10a) | `tag_removed` (10a) | Same event the rule uses (`queueContactEvent`), one job in the writer's transaction. |
| `field_changed` | `field_changed` (10a) | `field_changed` (10a) | Built-in field (`name`, `email`, `company`) or `custom:<id>`. Payload carries no values. |
| (contact date field; owner ask) | `contact_date` (10a) | no | New: a date custom field equal to today in the workspace time zone, optional yearly repeat (29 Feb kept on 28 Feb), start hour 0-23 (default 09:00). WhatsApp only: Instagram cannot message first. Needs a template step. |
| `time_based` (cron, time zone, audience, `once_per_contact`) | `schedule` (10a) | `schedule` (10a; only while `INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED`, like the rule) | Same cron, time zone fallback (`AUTOMATION_TIMEZONE`, then UTC), audiences (all, tags, custom field, segment), 10,000-contact cap and per-occurrence plan checks (`broadcasts`, `campaign_scheduling`, recipient limit, send room) as the rule; evaluated by the same per-minute `automation.schedule` job. One event run per contact and occurrence. A WhatsApp schedule flow needs a template step. Unlike the rule, a plan refusal skips the occurrence (logged) instead of switching the flow off. |
| `interactive_reply` (button / list ids, outside a run) | `button_reply` (10a) | `button_reply` (10a) | Exact ids (1-20), a tap no run was waiting for; a chat run, matched at the same tier as `template_reply`. Our own Instagram postback codes never match. |
| `ad_click` | `ad_click` | `ad_click` | |
| `appointment_booked` / `_cancelled` / `_rescheduled` / `_completed` / `_no_show` | same names | same names | Batch 5 event feed. |
| `order_created`, `order_paid`, `order_shipped`, `order_delivered`, `order_returned`, `payment_received`, `payment_failed` and `refund_completed` (backlog 348, own switch), `form_submitted`, `deal_stage_changed`, `cart_abandoned` | same names (Batch 5 event feed; `order_received` too) | same names where the feed offers them | Filters through `src/lib/events/trigger-filters.ts`. |

## Steps

| Rule step | Flow step (WA) | Flow step (IG) | Notes |
|---|---|---|---|
| `send_message` | `send_message` | `send_message` | |
| `send_buttons` | `send_buttons` | `send_buttons` (quick replies) | Waits for a tap: refused in an event flow (10a). |
| `send_list` | `send_list` | `send_list` (conditional: within Instagram's quick-reply limits, checked at publish) | Waits for a tap: refused in an event flow (10a). |
| `send_template` | `send_template` | no (no templates on IG) | Required in a WhatsApp date flow (10a). |
| `add_tag` / `remove_tag` | `set_tag` or Actions (`add_tag`, `remove_tag`) | same | 10a: a flow's tag and field writes pass the originating event on (loop guard). |
| `assign_conversation` (member / round robin) | `assign_agent` (member, round robin) | same | |
| `update_contact_field` | `set_attribute` / Actions `set_field` | same | |
| `create_deal` | Actions → `create_deal` | same | |
| `move_deal_stage` | Actions → `move_deal_stage` | same | |
| `wait` | `smart_delay` | `smart_delay` | Not in an event flow (10a refuses it at publish). Use Actions → Start flow into a chat flow that waits. |
| `condition` (`contact_field`, `tag_presence`, `time_of_day`, `message_content`) | `condition` (contact field, tag, time; message text through a keyword trigger or a saved answer variable) | same | |
| `send_webhook` | `api_request` | `api_request` | Same `safeFetch` runner, outbound intent, admin needed for secret headers. |
| `close_conversation` | Actions → `set_conversation_status` | same | |
| `notify_team` | Actions → `notify_team` | same | |
| `start_flow` | Actions → `start_flow` (or `connect_flow`) | same | |

## Settings

| Rule feature | Flow equivalent | Notes |
|---|---|---|
| Trigger filters (keyword match type, tag, field, ad ids, event filters) | Trigger config of the matching flow trigger | Same validation shapes. |
| Loop guard (originating event id `_contact_event_id`) | Same marker (10a) | Event runs carry it; set_tag / set_field / Actions pass it to the writer, so a flow cannot re-queue its own event. Integration test: two-flow add/remove loop stops after one round. |
| Bulk tag / field / import actions start no rule | Same for flows (10a) | Bulk writes never raise contact events; a bulk inbox assignment sets `app.bulk_action`. |
| Throttle | 10a: once per contact, flow and 30-second bucket | `flow_runs_event_start_key_idx` on `start_key`. |
| Runs alongside other automations | 10a: `run_kind = 'event'` runs next to the conversation's chat run | The one-active-run index now covers chat runs only. |
| `once_per_contact` | `schedule` trigger `once_per_contact` (10a) | Skips contacts this flow already has a run for. |
| Segment audience | `schedule` trigger `audience` (10a) | Read at each occurrence (dynamic), as the rule. |
| Channel (`automations.channel`) | `flows.channel_scope` | |
| Active / paused | flow status (draft, active, archived) and versions | |
| Logs (`automation_logs`) | `flow_runs`, run events, node stats | |

## Deliberate limits

- **A wait inside an event flow** (tag removed, field changed, assigned, contact date, any message, schedule) is refused at publish: event runs send and end, so they never hold a conversation next to its chat run. Workaround: Actions → Start flow into a chat flow that waits.
- **A plan refusal on a schedule** skips that occurrence (logged with the flow id) instead of switching the flow off as the rule does; the next occurrence is checked again.

## Copy to a flow (row 10b)

`POST /api/automations/[id]/copy-to-flow` builds a draft flow from one rule with the mapping above (`src/lib/automations/copy-to-flow.ts`, `RULE_TRIGGER_TO_FLOW` and `RULE_STEP_TO_FLOW`). What copies one to one, and what comes back as "needs attention":

- **Triggers:** all one to one where the flow side has the trigger on the rule's channel, filters kept. `new_message_received`, `interactive_reply` and `time_based` map to `message_received`, `button_reply` and `schedule`. A trigger the flow side does not offer on the rule's channel starts the draft by hand (`manual`) with the issue `triggerUnavailable`. A `time_based` rule without an audience (webhook-only) is refused as a schedule (`scheduleNeedsAudience`). WhatsApp-only event triggers on an Instagram rule start by hand too.
- **Steps:** all one to one, in run order; a condition's two branches continue at the step after it, as the rules engine climbs out of a branch. Noted: buttons and lists without "wait for reply" (a flow waits for the tap: `buttonsWait`), media on them (`mediaDropped`), link or automation actions on buttons (`buttonActionDropped`), `{{message.text}}` anywhere (`messageTextPlaceholder`), placeholders in a team notice (`noticePlaceholder`), a webhook with no body template (`webhookNoBody`), and a header that looks like a secret with a typed value (not copied: `webhookSecretHeader`). A webhook continues on 2xx and ends the run otherwise, as a failed rule step does.
- **Conditions:** tag presence, contact field (name, email, phone, company) and time of day copy one to one. A message-content condition (`conditionMessageContent`), a field a flow condition does not offer (`conditionFieldUnknown`) or an unreadable one (`conditionInvalid`) is left empty, which the publish validator refuses, so the draft cannot go live until it is fixed.
- **Settings:** channel kept; `once_per_contact` and the audience ride on the `schedule` trigger. The rule is never changed, turned off or deleted.

## Flow builder (row 10c)

With `AUTOMATION_RULES_INTO_FLOWS_ENABLED` on, the flow builder's trigger picker offers the seven triggers above per channel, each with a settings form that writes the trigger config in this table (`src/components/flows/triggers/rules-into-flows-fields.tsx`). With it off the picker is as before; a draft made by "Copy to a flow" still shows its trigger, read-only, with a note that it is off for now.
