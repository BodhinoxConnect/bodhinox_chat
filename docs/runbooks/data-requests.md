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
   - Stored files under `<workspace id>/` (media, avatars, exports, reports) are deleted right after. If storage fails, the `workspace.purge_storage` job retries daily for 30 days until `workspace_purges.storage_cleared_at` is set.
   - A purge cannot be undone. Record it in the request log with the `purged_at` date from `workspace_purges`.

**Personal account deletion.** This runs through `src/lib/auth/account-deletion.ts`. It anonymises the login identity, revokes sessions and API keys, and closes sole-member workspaces (30-day grace). `user_id` remains the audit identity, and tenant data is not deleted. That includes who asked for an AI call (`requested_by`, an id only: 13 months in `usage_events`, 400 days in `ai_usage_log`, backlog 367); the member's own AI limit goes with the membership.

**End-customer requests: interim manual procedure. Built tools are limited.**
- **Access or export:** a workspace admin can view the contact's record and conversation in the inbox. There is no per-contact export. Prepare the extract manually from the inbox and contact page, and send it through the workspace.
- **Erasure:**
  - Use **Erase all data** (contacts page → delete dialog, admins and owners; `POST /api/contacts/{id}/erase`). The request is audited (`contact.erasure_requested`) and queued before it is acknowledged. The worker's `contact.erase` job (`src/lib/privacy/contact-erasure.ts`) then removes:
    - the media files the customer sent (mirrored inbound media; library files stay), also when staff forwarded them to other chats (A01) or the customer had deleted the message first: the copies there then show the file as unavailable. A caption or text that was forwarded stays in those chats as a message of the business. Erasing somebody who only received a forwarded copy keeps the file of its sender. After an erasure the realtime rows of other chats can still name the file (not hold it) for up to 7 days, and a chat export prepared before it keeps the file for up to 24 hours;
    - processed raw WhatsApp webhook copies naming the number, on phone numbers no other workspace has ever had a row for (receipts carry no workspace id; on a number that moved between workspaces they are left to the 7-day retention sweep);
    - mentions of the contact's id or number (as a whole token) in this workspace's finished job payloads, and its pending outbound webhook deliveries that name the contact's id;
    - `instagram.comment_received` webhook deliveries that name one of the contact's Instagram ids (also the second id Unified Login uses for commenters), whatever their status; one being sent at that moment may still arrive, and is not tried again. The raw Instagram webhook receipts, which also hold the comment text and username, are **not** removed: the retention sweep deletes them 7 days after they arrived;
    - campaign parameters and errors, flow variables, automation logs and pending-step context;
    - its rows in open bulk contact updates of the public API (`api_contact_jobs`): a running one goes on without them;
    - what the AI heard about them in recorded calls and staff still had to decide or had decided (`ai_contact_suggestions`, v3.4-b); a plain Delete removes these too;
    - the translations of their messages for staff (`message_translations`, v3.4-c), which go with the messages; the audit row counts them;
    - the stored results of its sends and AI steps (`outbound_intents.result`: details an AI goal found, AI reply texts, values from an API step, message ids). The rows stay with their key and state, so nothing is sent a second time and an unclear send still waits for review. The key can still hold the provider's id of the message; `accepted` and `failed` rows go 30 days after their last change (the erasure is one), and closing an unclear one in Needs review starts that time;
    - ad-lead answers (kept as an `erased` tombstone so Meta cannot re-import them), unanswered AI questions, tasks about the contact, their chats or their deals (a task of an appointment stays with it, without its note and contact link; its title stays, so reword one that names the customer), WhatsApp form sessions and answers, notifications and realtime event copies;
    - the contact's number where somebody typed it in a website pop-up and never sent the code (v2.2-f; a code that was sent holds no number, and the row itself goes 30 days after the code expires);
    - the number and values typed for a **test SMS** (v2.3-a): they are encrypted in the `sms.send` job and cannot be searched for one person, so they are removed from every test SMS of the workspace, whatever its status, and from the contact's own SMS. A waiting SMS of another contact keeps its values and still goes out. A test still waiting is not sent (`number_removed`); one being sent at that moment may still arrive, and is not tried again. An unclear test can then only be marked in Needs review, not sent again;
    - the workspace's finished message log exports: downloads are refused at once and the hourly report sweep deletes the files (best effort: if that step fails, the worker logs `message log exports not expired` and the files end at their own 7 days). A copy someone already downloaded is outside the product;
    - finally the contact itself, with its conversations, messages, notes, tags, list memberships, channel identities and shop links (cart, address, where the link came from and when it was first opened).
  - **Not removed:** a contact card of this person that was shared in another customer's chat (A02). It is part of that chat; delete it there if the request covers it.
  - The job writes `contact.erased` to the audit log with counts only. Check it before telling the customer the erasure is complete.
  - **Kept, with the contact link cleared:** orders, payments, payment links, appointments and coupon redemptions (financial and business records). Record these as retained, with the legal reason (for example, tax records).
  - **Kept after an erasure and after a plain Delete: a stopped promotional SMS** (v2.3-b, `sms_kept_opt_outs`). When a contact with an SMS opt-out goes away or gets another number, the database keeps the time of the opt-out and a one-way code of the number (SHA-256 over the workspace id and the number), in that workspace only: no number, name, contact id or text. Purpose: the stop must still count when the same number is imported or created again; the new contact is opted out from its first moment, with the first date, so the 90 days without a new opt-in cannot be avoided. A contact that never stopped SMS leaves nothing.
    - **It is not anonymous.** There is no secret key in the code, and mobile numbers are few enough to try them all: whoever reads this table could find the numbers. Treat it as personal data, and name it among the retained data when you confirm an erasure (reason: respecting the person's own stop).
    - No screen, API, export or database role of the app or the worker can read it; only triggers on `contacts` use it. It ends with an allowed new opt-in (after 90 days) of the contact that has this number at that moment, or with the workspace. There is no other end date.
    - An Indian mobile number has one code in every notation (ten digits, with 0, 91 or +91). A number of another country with ten digits that start with 6 to 9 and was saved without its plus sign gets the code of the Indian number with those digits: too few SMS at worst, never one too many.
    - **It can stay on a number whose owner never stopped.** Always on the safe side (too few SMS), and only the owner of the database can end it: (a) an opted-out contact had a wrong number for a while: that number is kept too; (b) a person opted out on number 1, moved to number 2, opted in there and went back to number 1: the old stop returns, because the new opt-in was on number 2; (c) an import had a wrong "no" in the SMS column: deleting the contact and importing it again no longer puts it right, and with `SMS_CAMPAIGNS_ENABLED` off a member cannot record an opt-in at all.
    - **Proven mistake only** (written proof that this person did not stop SMS; note the ticket): with the migration role (`MIGRATION_DATABASE_URL`), in one transaction, with the workspace id and the number filled in. Write the number with + and its country code. If the contact is saved without the plus sign and is not Indian, stop and ask: its code is shared with an Indian number. Check that each statement touches the rows you expect before `COMMIT`; else `ROLLBACK`. For the `DELETE`, 0 or 1 row is normal. `UPDATE 0` for a contact that shows a stop means that the role cannot write contacts (forced row-level security): `ROLLBACK`. It gives no opt-in: somebody without one still gets no promotional SMS.

      ```sql
      BEGIN;
      DELETE FROM sms_kept_opt_outs
        WHERE account_id = '<workspace id>' AND number_code = sms_number_code('<workspace id>', '<number>');
      UPDATE contacts SET sms_opted_out_at = NULL, updated_at = now()
        WHERE account_id = '<workspace id>' AND sms_opted_out_at IS NOT NULL
          AND sms_number_code(account_id, phone) = sms_number_code('<workspace id>', '<number>');
      COMMIT;
      ```
    - Not kept: a general opt-out (`opted_out_at`, for example a WhatsApp STOP) or an Instagram one. Those still go with the contact.
  - A plain **Delete** (agents and above, also bulk and the data gateway) removes the contact row and what cascades from it only. Do not use it for an erasure request.
  - Unprocessed webhook receipts are left alone; processed copies older than 7 days are deleted by the retention sweep anyway.
- **Opt-out:** this is recorded on `contacts.opted_out_at` when the customer sends an English stop keyword (`src/lib/contacts/consent.ts`). Other languages need a manual opt-out by an agent.
- **Gap:** there is no opt-in evidence record. "Prove consent" requests cannot be answered from the product. This is listed in the pilot plan under "decide before live onboarding".

**Retention (automatic).** The hourly `data.retention_sweep` job deletes done jobs after 30 days, failed jobs after 90, and processed raw webhook receipts and realtime outbox events after 7 days. It never touches the kept SMS opt-outs (see above). Backup rows (v2.3-d, `message_fallbacks`; with the values and the text of a backup email, v2.3-e) go after 30 days when their message never got a report, and after 400 when they ended; erasing the contact deletes them at once. Pending jobs and unprocessed receipts are never deleted. It also clears the IP address on audit rows after 180 days, or at its next run once that person has deleted their account.

**Customer communication.** Confirm receipt, then confirm completion, stating what was deleted and what was retained and why. Do not include message content in emails.

**Request log.** Use a private sheet the owner keeps, not the repository, with these columns: date received, requester type (workspace or end customer), workspace id, verification method, action taken, data retained and reason, completed date, handled by.

**Follow-up.** Each manual step above is a product backlog item: per-contact export and opt-in evidence.
