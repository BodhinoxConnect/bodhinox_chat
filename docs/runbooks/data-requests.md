# Data requests (export, deletion, end-customer requests)

Requirement ids: SEC-01, SEC-04. Env var names only; no secrets, tenant ids or customer content belong in this file or in incident notes.

**Scope.** This runbook covers workspace data export, workspace deletion, and requests from end customers (the workspace's contacts).

**Detection.**
- A workspace owner asks through Settings → General → Delete workspace, or by email.
- An end customer writes to the workspace or to Bodhinox.
- Log every request in the request log (below) on the day it arrives.

**Response target.** Acknowledge within 3 working days and complete within 30 days of a verified request.

**Verification.**
- **Workspace requests:** these come only from the workspace owner. Export also allows admins. The product enforces this: password or recent Google sign-in, plus MFA when enrolled.
- **End-customer requests:** confirm control of the WhatsApp number, for example with a reply from that number in the inbox thread. Never act on a request that arrives only by email with no number match.

**Workspace export (self-service).**
1. An owner or admin opens Settings → Privacy & access → Export, which calls `POST /api/account/export`. MFA is required when the user has it.
2. The `workspace.export` job (`src/lib/jobs/workspace-export.ts`) writes a zip to private storage. It is ready for 7 days (`EXPORT_READY_DAYS`), and the sweep job removes it after that.
3. The member downloads it through `GET /api/account/export/[id]/download`.

If storage is not configured, the request answers `503 storage_not_configured`. In that case, configure S3 first; there is no manual export path.

The export includes `crm_record_links` (v2.1-h) when the workspace has at least one link (no file and no manifest count otherwise, so exports without a CRM are unchanged): which CRM record each contact is linked to, with the values copied from the CRM for the contact panel. CRM sign-ins (`crm_connections`) are never exported. Erasing a contact deletes its links and copied values in Bodhinox, not the person in the CRM.

**Workspace deletion (self-service).**
1. The owner calls `POST /api/account/deletion` (`src/lib/account/deletion.ts`). The workspace becomes `closing` for 30 days (`DELETION_GRACE_DAYS`) and sends stop. The owner can cancel with `DELETE /api/account/deletion` during the grace period.
2. After `purge_after`, the worker's daily `workspace.purge` job (`src/lib/privacy/workspace-purge.ts`) handles the workspace.
   - **`WORKSPACE_PURGE_ENABLED` unset (default):** dry run. The worker logs `[workspace-purge] dry run` with the workspace id, `due` or the refusal reason, and the row counts it would delete. Nothing changes.
   - **`WORKSPACE_PURGE_ENABLED=true`:** the job re-checks the workspace under row locks: still `closing`, past `purge_after`, and no live provider subscription (refusal reasons `not_due`, `live_subscription`). A cancel by the owner waits for the lock and wins. It then copies the workspace's Bodhinox tax invoices to `purged_invoices`, writes one `workspace_purges` row (workspace id, `purge_after`, purge time, row counts, invoices kept) and deletes the workspace. Every tenant table goes with it. `audit_logs` and billing records stay with `account_id` cleared.
   - Stored files under `<workspace id>/` (media, avatars, exports, reports) are deleted right after. The `workspace.purge_storage` job looks again on a later day, because an upload address given out before the purge still works for a few minutes, and only then sets `workspace_purges.storage_cleared_at`. If storage fails, it retries daily for 30 days. Record the files as deleted only when `storage_cleared_at` is set.
   - A purge cannot be undone. Record it in the request log with the `purged_at` date from `workspace_purges`.

**Personal account deletion.** This runs through `src/lib/auth/account-deletion.ts`. It anonymises the login identity, revokes sessions and API keys, and closes sole-member workspaces (30-day grace). `user_id` remains the audit identity, and tenant data is not deleted.

**End-customer requests: interim manual procedure. Built tools are limited.**
- **Access or export:** a workspace admin can view the contact's record and conversation in the inbox. There is no per-contact export. Prepare the extract manually from the inbox and contact page, and send it through the workspace.
- **Erasure:**
  - **First check the contact's phone number.** It must start with the country code (`+91 98765 43210`, not `98765 43210`); correct it if it does not. AI calls that no contact holds are found by the exact number (for India also with a 0 after 91), never by a guess, so a wrong form leaves them in place until their retention ends.
  - Use **Erase all data** (contacts page → delete dialog, admins and owners; `POST /api/contacts/{id}/erase`). The request is audited (`contact.erasure_requested`) and queued before it is acknowledged. The worker's `contact.erase` job (`src/lib/privacy/contact-erasure.ts`) then removes:
    - the media files the customer sent (mirrored inbound media; library files stay), also when staff forwarded them to other chats (A01) or the customer had deleted the message first: the copies there then show the file as unavailable. A caption or text that was forwarded stays in those chats as a message of the business. Erasing somebody who only received a forwarded copy keeps the file of its sender. After an erasure the realtime rows of other chats can still name the file (not hold it) for up to 7 days, and a chat export prepared before it keeps the file for up to 24 hours;
    - processed raw WhatsApp webhook copies naming the number, on phone numbers no other workspace has ever had a row for (receipts carry no workspace id; on a number that moved between workspaces they are left to the 7-day retention sweep);
    - mentions of the contact's id or number (as a whole token) in this workspace's finished job payloads, and its pending outbound webhook deliveries that name the contact's id;
    - `instagram.comment_received` webhook deliveries that name one of the contact's Instagram ids (also the second id Unified Login uses for commenters), whatever their status; one being sent at that moment may still arrive, and is not tried again. The raw Instagram webhook receipts, which also hold the comment text and username, are **not** removed: the retention sweep deletes them 7 days after they arrived;
    - campaign parameters and errors, flow variables, automation logs and pending-step context;
    - the contact's AI calls, and AI calls from the same number that were never linked to a contact, with their words and events (ca1-a), their summaries and captured fields (ca2-a), and the list of what the AI agent did in them (ca2-b). Tasks the agent made go with their calls, also those of an unknown caller. A booking or deal it made is erased or kept as any other of the contact's: **the title of a deal can hold the caller's words and stays** with the deal, without the contact, so reword one that names the customer. The audio goes with the hourly retention sweep: normally within about one hour, or about two hours after its upload address expires if a call was running;
    - the stored results of its sends and AI steps (`outbound_intents.result`: details an AI goal found, AI reply texts, values from an API step, message ids). The rows stay with their key and state, so nothing is sent a second time and an unclear send still waits for review. The key can still hold the provider's id of the message; `accepted` and `failed` rows go 30 days after their last change (the erasure is one), and closing an unclear one in Needs review starts that time;
    - ad-lead answers (kept as an `erased` tombstone so Meta cannot re-import them), unanswered AI questions, tasks about the contact, their chats or their deals (a task of an appointment stays with it, without its note and contact link; its title stays, so reword one that names the customer), WhatsApp form sessions and answers, notifications and realtime event copies;
    - the contact's number where somebody typed it in a website pop-up and never sent the code (v2.2-f; a code that was sent holds no number, and the row itself goes 30 days after the code expires);
    - the workspace's finished message log exports: downloads are refused at once and the hourly report sweep deletes the files (best effort: if that step fails, the worker logs `message log exports not expired` and the files end at their own 7 days). A copy someone already downloaded is outside the product;
    - finally the contact itself, with its conversations, messages, notes, tags, list memberships and channel identities.
  - **AI calls that belong to no contact (ca1-a).** The erase job needs a contact, so:
    - **An unknown caller, or a caller whose contact was deleted the ordinary way:** create a contact with that number, including the country code, then use **Erase all data** on it. The job finds the calls by number, and through them the tasks the AI agent left for staff.
    - **An unknown caller's task ends with the words of its call (ca2-b).** The workspace's days for call words also delete the caller's number and every task the AI agent made in that call, **also one that is still open**: by then nobody could call back, and no request could find it. So work on such tasks before those days end. Deleting one AI call deletes them too; the task of a caller who is a contact stays.
    - **A withheld or unusable number, or one too short to save as a contact (under 6 digits):** nothing links the call to a person. Ask for the day, time and line, find that one call and delete only it. Only an admin or owner with `voice.settings` may do this, and only after the call has ended; it is audited as `voice.call.deleted` without the number. How: see **Deleting one AI call (ca1-e)** below.
  - **Erasing during a live AI call (known limit).** The call is deleted and the voice service must hang up. If the voice server crashes after the erasure and before it hangs up, the call can be stored again as a new one with the caller's number. After an erasure during a call, check for a new call from that number and repeat the erasure if there is one.
  - The job writes `contact.erased` to the audit log with counts only (`voiceCalls` is the number of AI calls removed). Check it before telling the customer the erasure is complete.
  - **Kept, with the contact link cleared:** orders, payments, payment links, appointments and coupon redemptions (financial and business records). Record these as retained, with the legal reason (for example, tax records).
  - A plain **Delete** (agents and above, also bulk and the data gateway) removes the contact row and what cascades from it only. Its AI calls stay, with their words, as calls of an unknown caller with that number, until their retention ends. Do not use it for an erasure request.
  - **Clear messages** and **Delete chat** (A01 225) remove no AI call. The call, its words, its audio and the tasks the AI agent left for staff (ca2-b) stay with the contact until their retention ends; after Delete chat only owners and admins see it (today no call is linked to a chat yet, so only they see phone calls at all). Delete the call itself (below), or use **Erase all data** for the person.
  - Unprocessed webhook receipts are left alone; processed copies older than 7 days are deleted by the retention sweep anyway.
- **Opt-out:** this is recorded on `contacts.opted_out_at` when the customer sends an English stop keyword (`src/lib/contacts/consent.ts`). Other languages need a manual opt-out by an agent.
- **A wrong value from an AI call (ca2-a).** **Undo** on the captured field puts the earlier value back, and a connected CRM that takes later changes gets it as well. When the field was empty before, the undo empties it here, but nothing is sent to the CRM: empty values are never sent, so that a blank here cannot erase data there. The CRM keeps the wrong value. For a correction request, clear it in the CRM by hand.
- **Deleting one AI call (ca1-e).** An admin or owner with `voice.settings` opens the call from **Calls** (`/inbox/calls/ai/<call id>`) and chooses **Delete call**, after the call has ended. The call, its words and its events go at once; the audio can no longer be played and its file is removed by the hourly retention sweep, normally within one to two hours. It is audited as `voice.call.deleted` without the number. A call whose voice server is still sending is refused as running, also when the app had given it up; try again after two minutes. Deleting or erasing a call also takes its minutes out of this month's "minutes used" count (nothing is billed by it today). Erasing a whole contact is **Erase all data** above.
  - **While `VOICE_AGENT_ENABLED` is off** (for example after a rollback) the page is hidden, but `DELETE /api/voice/calls/<call id>` still works. Find the id with a read-only query on `voice_calls` by workspace, start time and line, and select only the id, the time and the line. The workspace's own admin then sends the request from the signed-in app, with the `x-csrf-token` header set to the value of the `__Host-bnx_csrf` cookie (`bnx_csrf` without HTTPS). 200 means deleted, 404 not found, 409 `call_running` that the call has not ended or its voice server is still sending. Never delete the row by hand: the audio file and the audit row would be missed.
- **Gap:** there is no opt-in evidence record. "Prove consent" requests cannot be answered from the product. This is listed in the pilot plan under "decide before live onboarding".

**Retention (automatic).** The hourly `data.retention_sweep` job deletes done jobs after 30 days, failed jobs after 90, and processed raw webhook receipts and realtime outbox events after 7 days. Pending jobs and unprocessed receipts are never deleted. For AI calls it deletes the audio, the words, the events, the summary and the captured fields with their quotes (ca2-a; a value already on the contact stays there, and can no longer be undone) after the workspace's own number of days (90 unless changed) and clears a caller number that no contact holds; the call itself stays, without them. It also clears the IP address on audit rows after 180 days, or at its next run once that person has deleted their account.

**Customer communication.** Confirm receipt, then confirm completion, stating what was deleted and what was retained and why. Do not include message content in emails.

**Request log.** Use a private sheet the owner keeps, not the repository, with these columns: date received, requester type (workspace or end customer), workspace id, verification method, action taken, data retained and reason, completed date, handled by.

**Follow-up.** Each manual step above is a product backlog item: per-contact export and opt-in evidence.
