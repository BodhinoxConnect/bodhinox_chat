# CRM call log (v2.1-j)

Finished and missed WhatsApp calls are added to the connected CRM as one call activity per call, on the person the contact is already
linked to. Off by default.

## Turning it on

- Needs `WHATSAPP_CALLING_ENABLED=true` on web and worker, and the CRM's own switch (for example `CRM_HUBSPOT_ENABLED`).
- An admin turns on **Log WhatsApp calls** on the CRM card in Settings > Integrations. **Add a recording link** is a second, separate
  option (off by default, only while calls are logged).
- With calling off the two switches are hidden, a PATCH answers `not_enabled`, and a job already queued does nothing.

## What is sent

One activity per call, through the CRM's call type:

| CRM | Activity |
| --- | --- |
| HubSpot | a call (`hs_call_status` `COMPLETED` for an answered call, `NO_ANSWER` otherwise; duration in milliseconds) |
| Zoho CRM | a record in Calls (Inbound, Outbound or Missed) |
| Salesforce | a Task with subtype Call |
| LeadSquared | an activity when an activity code is set, otherwise a note |

Each activity holds, in fixed English:

- a title: Incoming WhatsApp call, Missed WhatsApp call, Outgoing WhatsApp call, or Outgoing WhatsApp call, not answered;
- the time the call started, its direction, `Outcome: answered | missed | declined | failed | unclear` and, when answered, `Length: m:ss`;
- `Open the chat: <app>/inbox?c=<chat>` (or `/inbox/calls` when the call has no chat);
- with **Add a recording link** on and a recording ready or processing: a line that the recording plays in the chat in Bodhinox (sign-in needed).

Never sent: the audio, a storage or signed URL (HubSpot's `hs_call_recording_url` is never set, because it expects an audio file HubSpot
fetches itself), a transcript or AI summary, the phone number, who answered, the Meta call id or SDP.

## When

- Only contacts already linked to a record of that CRM. Nobody is looked up or created when a call ends.
- The database trigger `whatsapp_calls_crm_call_log` queues the job when a call first reaches an end state (completed, missed, rejected,
  failed or unknown); a later change, such as unknown to completed, queues nothing more.
- The job runs 2 minutes after the call ends, so a call closed as unknown can settle and a recording can finish.
- Calls that ended before the switch was turned on are not sent.

## Once only, and unclear outcomes

The job key, the sync log's key (`call_log:<call>`) and the send intent (`crm:<connection>:<call>:call_log`) keep it to one activity per
call per connection. A timeout or a 5xx after sending leaves the row **unknown**: it is never sent again by itself. An admin checks the
CRM and uses **Send again** (in Needs review or the log) or **It was sent**. A definite refusal is **Failed** with Try again. A call whose
contact is no longer linked is skipped (`not_linked`) and can be tried again once linked.
