# Khaga Support: customer ticketing plan

Status: approved by the owner 2026-12-07 with all recommended answers (§11) and the additions in §12. Build in progress.

Repos:
- **Chat**: `BodhinoxConnect/bodhinox_chat`. Paths are on `origin/main` c315ceda unless marked P2 (`origin/V1_UI_Change_P2`, read-only).
- **SOP**: `bodhinoxtech/bodhinox_connect_test`, live at https://support.bodhinoxconnect.in.

Inputs: the owner's answers to the 8 P2-GAP decisions plus the new requirements (2026-12-07), and `docs/v1-ui/P2-GAP.md`.

## 0. Decisions at a glance

| # | Decision | Why |
|---|---|---|
| D1 | **SOP owns the ticket; chat owns the customer thread.** | The standard helpdesk-plus-messenger split (Zendesk, Intercom). Staff work in one place; what the customer saw stays in the product. |
| D2 | **Signed server-to-server link in both directions**: HMAC-SHA256 `t=,kid=,v1=` (format of `src/lib/webhooks/sign.ts`), one secret per direction, replay window ±300 s, `event_id` idempotency, transactional outbox on each sender, backoff 10 s → 4 h over 8 attempts, plus a catch-up pull feed. | Follows chat's durability rules and reuses existing code. |
| D3 | **Attachment bytes stay in chat's S3** under the workspace prefix; SOP keeps metadata and streams files through its own origin via 5-minute presigned URLs. | Workspace deletion and retention stay in one place (`deleteWorkspaceObjects`); SOP's CSP stays `'self'`. |
| D4 | **Drop the chat console Support inbox (P2.3).** SOP replaces it; the third chat PR becomes the **support link**. | Two staff tools would fight over ticket state. |
| D5 | **Unsent page notes become server-side drafts, private to each member** (owner decision 4). | Screenshots don't fit in localStorage; drafts work across devices and survive sign-out; never sent to SOP until the member sends them. |
| D6 | **Support agents are a separate SOP grant (`cs_agents`) and must use TOTP MFA.** | Customer data must not be visible to every tester or SOP admin. |

Owner decisions carried over:
- 1: three PRs per feature area (§10).
- 2: labels say **"Khaga Support"** (overrides P2-GAP's "Khaga AI").
- 3: owners and admins read teammates' threads, read-only.
- 5: add "Khaga Support usage on the platform key" to `docs/backlog/ai-follow-ups-2026-12-06.md` (create the file in C1; it is not on main).
- 6: opening a ticket in SOP sends `ticket.viewed` to chat, which writes a workspace `audit_logs` row `support.viewed`.
- 7: no staff email; SOP in-app badge and tab-title count.
- 8: help search text stays in `?q=`.

## 1. What exists today

**SOP app** (Node 24, plain `node:http`, `pg`; PGlite for dev and tests)

| Area | Facts | Files |
|---|---|---|
| Server | One handler. Every non-GET `/api/*` needs `X-Requested-With: sop` and Origin == `PUBLIC_URL`. Errors logged as code + message. | `server/app.js` (routes ~L1439–1475; origin check L241, L1488) |
| Auth | Email + password (scrypt), approved-user gate, 30-day sliding HttpOnly `sop_session` cookie (Lax, Secure in prod), in-memory rate limiter. **No MFA.** | `server/app.js` L255–291, `server/security.js`, `server/http.js` |
| DB | Ordered idempotent `MIGRATIONS` steps 1–4 ("never edit a shipped step"), advisory-lock migrator. | `server/db.js` |
| Internal tickets | `tickets` (bug/feature, BUG-/FEAT-), `ticket_events`, `screenshots` (bytea, 2 MB, JPEG/PNG/WebP, magic-byte `looksLike`). Testers see their own; admins see all. | `server/db.js` steps 2–3; `server/app.js` L1083–1422 |
| UI | Static pages from `sop-src/build.mjs`: `/` (guide + tester), `/admin`. CSP `default-src 'self'; img-src 'self' data: blob:; connect-src 'self'`. | `server/http.js` L14, `sop-src/` |
| Tests | `node --test` on PGlite via `test/helpers.js` | `test/*.test.js` |
| Outbound | None (no fetch, mailer or worker). | – |

Note: `npm run build` rewrites `bodhinox-support-sop.html` (`sop-src/build.mjs` L65, L465). Build SOP PRs in a clean worktree or set `SOP_OUT` to a scratch path.

**Chat pieces reused**

| Need | Existing piece |
|---|---|
| Signing | `src/lib/webhooks/sign.ts` (`buildSignatureHeader`, `verifySignatureHeader`, 300 s tolerance) |
| Queue and backoff | `src/lib/jobs/queue.ts` (`enqueueJob`, dedupe keys, `lane_key`), `retry.ts` (10 s … 4 h, `LONG_RETRY_ATTEMPTS`=8), `lanes.ts`, `handlers.ts` |
| Atomic enqueue from SQL | trigger precedent `prisma/migrations/20261116080003_catalog_push_triggers` |
| Storage | `src/lib/storage/policy.ts` (buckets, `account-<id>/` prefix, `validateUpload`), `server.ts` (`putMedia`, presigned GET 900 s, `deleteWorkspaceObjects`); `sharp` already a dependency |
| Routing | `src/proxy.ts` exemption list |
| Retention, deletion | `src/lib/jobs/data-retention.ts`, `src/lib/platform/deletion.ts` |
| P2 reference | migration `20270117000000_khaga_support`, `src/lib/support/{support,support-input,khaga}.ts`, `src/components/support/{khaga-support.tsx,annotation-meta.ts}` |

## 2. Link between the apps

### 2.1 Ownership

| Data | Owner | Copy on the other side |
|---|---|---|
| Member and Khaga messages, member attachment bytes, drafts, the member-visible thread | Chat | SOP: `cs_messages`, `cs_attachments` (metadata) |
| Ticket workflow: status, priority, assignee, queue, tags, SLA, internal notes, macros, merges, agents | SOP | Chat: projection only (`ticket_key`, `ticket_status`); internal notes **never** cross |
| Staff public replies | Written in SOP; chat's copy is the record of what the customer saw | Both |
| CSAT | Recorded in chat, applied in SOP | Both |

Every message keeps the UUID it was written with; both sides upsert on it, so a repeated event changes nothing.

### 2.2 Contract `support-link/v1`

Same contract doc in both repos (`docs/support-link-v1.md`) with shared `test-vectors.json` checked by both test suites.

| Direction | Endpoint | Events / purpose |
|---|---|---|
| Chat → SOP | `POST https://support.bodhinoxconnect.in/link/v1/events` | `ticket.created` (requester, workspace, context, transcript, attachment metadata), `message.created`, `conversation.resolved`, `conversation.reopened`, `csat.submitted`, `workspace.deleted`, `member.deleted`, `ping` |
| SOP → Chat | `POST https://app.bodhinoxconnect.in/api/support-link/v1/events` | `staff.message.created`, `ticket.status`, `csat.requested`, `ticket.viewed`, `ping` |
| SOP → Chat (read) | `POST /api/support-link/v1/files/url` (signed `{attachment_id}`) | 5-minute presigned GET for one support object |
| SOP → Chat (read) | `POST /api/support-link/v1/changes` (signed `{cursor}`) | Catch-up feed of chat outbox events |

The SOP route is under `/link/v1/*`, outside `/api/`, so the cookie and Origin check doesn't apply; the HMAC is its only authentication. The chat route is added to the `src/proxy.ts` exemption list.

### 2.3 Envelope and verification

```
X-Khaga-Link-Signature: t=<unix>,kid=<key id>,v1=<hex hmac(t + "." + rawBody)>
{ "event_id": uuid, "kind": "...", "occurred_at": iso, "account_id": uuid,
  "conversation_id": uuid, "seq": int, "data": {...} }
```

Receiver, in order:
1. Read the raw body, bounded to 256 KB.
2. Look up the key by `kid`; accept current and next secret (rotation).
3. `t` within ±300 s.
4. Constant-time signature compare.
5. Insert `event_id` into receipts; on conflict return 200 `{duplicate:true}`.
6. Apply in the same transaction, commit, return 200.

Applying an event is one local transaction with no external side effect, so it runs inline; answering after commit gives the sender a definite "delivered". Errors: 401 `bad_signature`/`stale`, 409 `unknown_conversation`, 422 `invalid`, 503 `link_disabled`. Logs carry code and `event_id` only. Receipts kept 30 days.

### 2.4 Durability on each sender

| Step | Chat | SOP |
|---|---|---|
| Outbox | `support_link_outbox` row in the same `withTenant` transaction as the message or status change | `cs_outbox` row in the same transaction as the reply or status change |
| Wake-up | AFTER INSERT trigger enqueues `support.link_deliver` (dedupe `support-link:<event_id>`, lane `support:<conversation_id>` for per-thread order) | In-process loop every 2 s: `FOR UPDATE SKIP LOCKED LIMIT 20` ordered by `(ticket_id, created_at)` |
| Attempt | 5 s timeout; 2xx or duplicate = delivered | Same |
| Retry | `retry.ts` backoff, 8 attempts (~7.5 h) | Same schedule |
| Gives up | Row and job `failed`; shown in Platform → Health; **never cleared automatically** | Row `failed`; reply shows **Not delivered · Retry**; Link health tile counts it; never cleared automatically |
| Uncertain outcome | Safe redelivery: receiver dedupes on `event_id`, message id is the PK | Same |
| Catch-up | – | Every 5 min, pull chat's `/changes` from the saved cursor |
| Kill switch | `SUPPORT_LINK_ENABLED=false`: events wait in the outbox | `LINK_ENABLED=false`: same |

Receivers order messages by origin `occurred_at`; `seq` per conversation and direction detects gaps (logged by code; the catch-up pull fills them). The `workspace.deleted` outbox row is written in `src/lib/platform/deletion.ts` before the delete, and `support_link_outbox.account_id` has no FK so it survives the cascade.

## 3. Attachments and screenshots

| Topic | Decision |
|---|---|
| Where | Chat S3, new logical bucket `support-files` in `policy.ts`. Key `account-<id>/support/<conversation_id or drafts/<user_id>>/<attachment_id>`, so `deleteWorkspaceObjects` already covers it. |
| Member upload | `POST /api/support/attachments` (multipart): session, `assertMutation`, rate limit, bounded body; stores the object and a `support_attachments` row in state `draft`. A message references up to 5 draft ids, which become `attached` in the message's transaction. |
| Limits | 10 MB per file, 5 per message, 25 MB per message, 30 draft files per member. Screenshot ≤ 1 MB WebP, 1600×1200. |
| Types | png, jpeg, webp, gif, pdf, txt, csv, log, json, docx, xlsx, mp4, webm. Refused: svg, html, js, exe, archives. |
| Sniffing | Magic bytes checked against the declared type; images **re-encoded with `sharp`** (strips EXIF/GPS, defeats polyglots); mismatch → 415. |
| Malware | R1: allowlist, sniffing, re-encoding, non-images served as `Content-Disposition: attachment` with `nosniff` and `CSP: default-src 'none'; sandbox`, plus a "Not scanned" badge in SOP. R2: ClamAV sidecar; infected files quarantined. |
| Member reads | `GET /api/support/attachments/:id` streamed through a session-checked route under RLS (uploader, or owner/admin for teammates' threads). No presigned URL reaches the member. |
| Staff reads | SOP `GET /api/cs/attachments/:id` (agent + MFA) calls chat's signed `files/url` and streams the file with the same headers; the S3 host never reaches the SOP browser. |
| Staff attachments | R2, same rules via a signed chat endpoint. |
| Retention | Drafts 30 days; attached files 12 months after the ticket closes; immediate removal on workspace deletion. |
| Logs | Codes, ids and byte counts only. |

## 4. Privacy and data minimisation

| Crosses to SOP | Never crosses |
|---|---|
| Workspace: `account_id`, name, plan, subscription status, locale, time zone, created date | Inbox, contacts, conversations, broadcasts, orders, tokens, provider ids, keys |
| Requester: chat `user_id`, display name, email, workspace role (Q2) | Phone, IP, password or session data |
| What the member chose to send: text, annotations, masked screenshots, files | Unsent drafts |
| Context: page path without query or hash, parsed browser/OS, viewport, app build sha, time | Raw user agent, full URLs, query strings |
| Khaga transcript before hand-off | Khaga prompts, model metadata |

**R3 fix (`annotation-meta.ts`, C2).** `describeElement` returns `{tag, role, label}`. `label` comes only from `aria-label`, `title` or heading text, and only when no ancestor has `data-support-redact`. `textContent` is never read inside `[data-support-redact]`, `role=row|listitem|grid|table|log`, `li`, `tr` or `[data-slot=conversation-item]`. Add `data-support-redact` to the inbox list, thread and bubbles, contact rows and detail panel, broadcast recipient lists, order and customer views, and the notification list. Unit test: a note on an inbox or contact row carries no name or preview text.

**Screenshots (C2).** Lazy-loaded `modern-screenshot` (new dependency, Q4). Before rasterising, every redacted subtree, `input[type=password]`, `[data-private]` and `iframe` is replaced by a grey box; crop = element box + 48 px. The member sees the exact image before attaching and can remove it. Composer hint: "Don't paste your customers' personal data."

**Deletion.** On `workspace.deleted` or `member.deleted`, SOP keeps ticket shells (number, dates, status, priority, SLA metrics, CSAT) and removes bodies, annotations, attachment metadata, requester name and email and workspace name, setting `redacted_at`.

## 5. Staff auth and mapping

| Item | Design |
|---|---|
| Who | `cs_agents(user_id → users.id, role agent/lead/admin, display_name, active)`. Users without a row get 404 on `/support` data and `/api/cs/*`. Bootstrap super admin gets cs admin; only cs admin manages agents. |
| MFA | TOTP (RFC 6238, `node:crypto`), required on first `/support` visit; secret AES-GCM encrypted with `MFA_ENC_KEY`; 10 hashed recovery codes; `sessions.mfa_at` within 12 h for cs reads and writes (writes also keep the CSRF/Origin checks). |
| Sessions | 12 h idle on cs routes; sign-out ends all sessions; disabled agents lose access immediately. |
| Mapping to chat | SOP is one service principal (HMAC). Each staff event names `{agent_ref, display_name, email}`. Chat stores `staff_ref`, `staff_name` (shown as "Asha · Bodhinox Support") and `staff_email` (audit only, never returned to members). |
| Secrets | Server env only. SOP: `LINK_SECRET_IN`, `LINK_SECRET_OUT`, `LINK_KID`, `CHAT_LINK_URL`, `MFA_ENC_KEY`. Chat: `SUPPORT_LINK_SECRET_IN`, `SUPPORT_LINK_SECRET_OUT` (each with `_NEXT`), `SUPPORT_LINK_URL`. |
| Audit | SOP `cs_events` for every view and action; existing `audit` table for auth/MFA. Chat `audit_logs` `support.replied`, `support.status`, `support.viewed` with `{agent_ref, chars}`, never text. |

## 6. Data model

### 6.1 SOP migration step 5 (additive; never touches `tickets`, `ticket_events`, `screenshots`)

| Table | Key columns |
|---|---|
| `cs_agents` | `user_id` PK FK users, `role` (agent, lead, admin), `display_name`, `active`, `created_at` |
| `users` / `sessions` (+cols) | `totp_secret_enc`, `mfa_enabled_at`, `mfa_recovery` (hashes); `sessions.mfa_at` |
| `cs_workspaces` | `account_id` PK, `name`, `plan`, `sub_status`, `locale`, `tz`, `redacted_at`, `updated_at` |
| `cs_requesters` | `user_id` PK (chat id), `account_id`, `name`, `email`, `role`, `redacted_at` |
| `cs_queues` | `id`, `name` UNIQUE; seeded General, Billing, Technical |
| `cs_tickets` | `id` PK, `number` (key `CS-0001`), `conversation_id` UNIQUE, `account_id`, `requester_id`, `subject`, `topic`, `status` (new, open, pending, on_hold, solved, closed), `priority` (low, normal, high, urgent), `queue_id`, `assignee_id`, `tags[]`, `duplicate_of`, `follow_up_of`, SLA due/at columns, `last_customer_at`, `last_agent_at`, `csat`, `csat_comment`, `version`, `redacted_at`, timestamps |
| `cs_messages` | `id` PK (origin id), `ticket_id`, `kind` (customer, khaga, public, internal, system), `requester_id`/`agent_id`, `body` ≤ 4000, `annotations` jsonb, `occurred_at`, `received_at`, `delivery` (pending, delivered, failed), `tsv` + GIN |
| `cs_attachments` | `id` PK (chat id), `ticket_id`, `message_id`, `kind`, `name`, `mime`, `size`, `width`, `height`, `scan_state` |
| `cs_macros` | `id`, `title`, `body`, `actions` jsonb, `shared`, `owner_id`, `uses` |
| `cs_sla_policy` | `priority` PK, `first_response_min`, `next_response_min` |
| `cs_events` | `id`, `ticket_id`, `actor_id`, `kind`, `from`, `to`, `detail` (no content), `at` |
| `cs_link_receipts` | `event_id` PK, `kind`, `received_at` (30-day sweep) |
| `cs_outbox` | `event_id` PK, `ticket_id`, `kind`, `payload`, `status`, `attempts`, `next_attempt_at`, `last_error`, `created_at`, `delivered_at` |
| `cs_link_state` | single row: `changes_cursor`, `last_in_at`, `last_out_at` |

Separation: separate tables, routes (`/api/cs/*`, `/link/v1/*`), page (`/support`) and grant (`cs_agents`). `/api/admin/tickets` and its CSV never read `cs_*`, with a test both ways.

### 6.2 Chat changes to the P2 model (C1 migration, timestamp after `20270121000000`)

| Change | Detail |
|---|---|
| `support_conversations` (+) | `ticket_key`, `ticket_status`, `topic` (question, broken, billing, idea), `closed_at`, `csat`, `csat_comment` ≤ 500, `csat_at`, `link_seq`. P2 `status` (bot, open, resolved) stays the member's view. |
| `support_messages` (+) | `staff_ref`, `staff_name`; staff messages use the SOP id as PK. Annotation schema `{id, path, element:{tag,role,label}, note, selector, rect, viewport, screenshot_id, captured_at}`. |
| `support_attachments` (new) | `id`, `account_id`, `conversation_id`, `message_id`, `user_id` or `staff_ref`, `kind`, `name`, `mime`, `size`, `width`, `height`, `sha256`, `object_key`, `state`, `scan_state`, `created_at`. FORCE RLS: drafts uploader-only; attached follow thread visibility. |
| `support_drafts` (new) | `id`, `account_id`, `user_id`, `path`, `selector`, `element`, `note`, `rect`, `viewport`, `screenshot_id`, timestamps. FORCE RLS `user_id = app_user_id()` only (admins can't read). Max 30 per member. |
| `support_link_outbox` (new) | `id` (event_id), `account_id` (no FK), `conversation_id`, `kind`, `payload`, `seq`, `status`, `attempts`, `last_error`, timestamps. App role INSERT only; worker SELECT/UPDATE; trigger enqueues `support.link_deliver`. |
| `support_link_receipts` (new) | `event_id` PK, `received_at` |
| Definers | Not P2's `crm_platform_support_*`. Instead `crm_support_link_staff_message`, `_status`, `_viewed`, `_file`: SECURITY DEFINER, pinned `search_path`, EXECUTE for `bodhinox_worker` only, each writing the tenant audit row. |
| Kept from P2 | RLS model, column grants, composite FKs, `client_ref` idempotency, R1/R2/R4 fixes, `rls-sweep` coverage |

New chat code: `src/lib/support/link/{sign-link,outbox,deliver,receive,changes}.ts`; job `support.link_deliver`; routes `src/app/api/support-link/v1/{events,files/url,changes}`; `src/app/api/support/{attachments,attachments/[id],drafts,drafts/[id],conversations/[id]/csat}`.

## 7. Product scope (R1 ships with P2 · R2 a few weeks after · Later = backlog)

| Capability | Release | R1 shape |
|---|---|---|
| Khaga answers first; **Talk to a person** creates the ticket | R1 | Topic picker at hand-off (Question / Something's broken / Billing / Idea) sets queue and tag |
| Statuses | R1 | new → open → pending → on hold → solved → closed (auto 4 days after solved). Customer reply reopens pending/solved; after closed, a follow-up ticket. |
| Priority | R1 | low, normal, high, urgent |
| SLA timers | R1 / R2 | R1 calendar-time first/next response, countdown chip, "Breaching" view. R2 business hours. |
| Assignment and queues | R1 / Later | Self-assign, assign, seeded queues, views (Unassigned, Mine, All open, Pending, Breaching, Solved). Later round robin. |
| Internal notes vs public replies | R1 | Composer tabs; notes never sent to chat |
| Macros / canned replies | R1 | Placeholders plus optional status, priority and tag actions |
| Tags | R1 | Free tags with autocomplete |
| Context panel | R1 / R2 | Requester, workspace, page and browser, earlier tickets, console link. R2 diagnostics via the consented support grant. |
| Merge / duplicates | R1 / R2 | R1 close as duplicate (same workspace). R2 full merge. |
| CSAT | R1 | Good/Bad + comment card in the chat thread on solve |
| Search | R1 | Postgres full-text plus filters |
| Reporting dashboard | R2 | Volume, median first response, SLA breach %, CSAT %, backlog |
| Notifications | R1 / Later | SOP badge, tab-title count, 15 s poll; chat unread dot. Later email/Slack. |
| Audit trail | R1 | `cs_events` timeline; chat `audit_logs` `support.*` |
| RBAC | R1 | agent, lead (+ macros, SLA, reassign), admin (+ agents, link settings) |
| Member attachments | R1 | §3 |
| Staff attachments, AV scanning | R2 | §3 |
| Annotation preview card | R1 | Below |
| Collision safety | R1 / R2 | R1 `version` check → 409 "updated by X, reload". R2 live presence. |
| AI for agents | Later | Must not use workspace credits |

**Annotation preview card** (same in chat and SOP): 96×60 thumbnail opening a lightbox; monospace chip `<button/>` with the safe label; page path; **More details** disclosure (note, selector, viewport, capture time). Files show as cards (icon, name, size, Download); images get thumbnails.

## 8. Unsent page-note drafts (owner decision 4)

| Option | For | Against |
|---|---|---|
| Browser (P2 localStorage) | No server work | ~5 MB quota, lost on another device, shared-computer risk |
| **Server per member (recommended)** | Holds screenshots, cross-device, survives sign-out, bounded, RLS | One table, three routes |

Design: `support_drafts` plus draft attachments; optimistic save; launcher badge with draft count; **Attach to message** moves drafts into the message in one transaction and deletes them; 30-day expiry; removed when the member leaves; private to the author; never sent to SOP. P2's localStorage key is dropped (P2 never shipped).

## 9. Domain move to support.bodhinoxconnect.in

| Item | Change |
|---|---|
| Railway and GoDaddy | Done 2026-12-07: custom domain on the SOP service, CNAME `support`, TXT verification, certificate valid, `PUBLIC_URL=https://support.bodhinoxconnect.in`. |
| Canonical host | Any request whose `Host` isn't `PUBLIC_URL`'s host: GET/HEAD → 308 to the canonical URL, other methods → 421; `/healthz` exempt. Replaces today's confusing 403 at sign-in on the old host. |
| Cookies | Host-only; move to `__Host-sop_session` in production, reading both names for 30 days. |
| Same-site sibling | `support.` and `app.` are same-site, so SameSite=Lax gives no CSRF protection between them. Both apps already check exact Origin; add a test on each side that the other host's Origin is refused. |
| Headers | HSTS stays (no `includeSubDomains`); CSP unchanged. |
| Links | `README.md`, `.env.example`, `docs/support-link-v1.md`; chat `SUPPORT_LINK_URL` points at the new host; console links go to `https://app.bodhinoxconnect.in/platform/...`. |

## 10. Delivery

### 10.1 PRs

| PR | Repo / branch | Contents | Size | Depends on | Parallel with |
|---|---|---|---|---|---|
| **C0** | chat `docs/v1-p2-gap-report` (this PR, #148) | This plan, P2-GAP decisions, `docs/support-link-v1.md`, `test-vectors.json` | ~400 | – | S1 |
| **S1** | SOP `chore/support-domain` | Canonical-host redirect, `__Host-` cookie, README and `.env.example`, cross-origin test | ~200 | – | all |
| **C1** | chat `feat/v1-p2-khaga-support-backend` | P2.1 + §6.2 migration (new timestamp), attachments, drafts and CSAT routes, `support-files` bucket, `sharp`, R1/R2/R4 fixes, rate limits, retention, backlog file. No console definers or routes. | ~3,000 | C0 | S1, S2 |
| **S2** | SOP `feat/cs-backend` | Migration step 5, `server/cs/{routes,link,outbox,mfa,sla,search}.js`, hooks in `app.js`, `index.js`, `http.js`, MFA, `/api/cs/*`, attachment proxy | ~2,400 | C0 | C1, C2 |
| **C2** | chat `feat/v1-p2-khaga-support-ui` | P2.2 panel, "Khaga Support" labels, R3 fix + `data-support-redact`, screenshot capture and masking, preview card, file composer, ticket header, CSAT card, drafts UI, 4 locales | ~2,400 | C1 | C3, S2, S3 |
| **C3** | chat `feat/v1-p2-support-link` (replaces P2.3) | Link signing, outbox trigger, `support.link_deliver`, inbound route and definers, `files/url`, `changes`, `workspace.deleted`, `proxy.ts` exemption, Health, runbook, feature inventory | ~1,400 | C1 | C2, S3 |
| **S3** | SOP `feat/cs-agent-ui` | `/support` page: views, ticket page, composer, macros, tags, context panel, SLA chips, preview cards, Link health, agent admin, MFA screens | ~2,600 | S2 | C2, C3 |
| **C4 / S4** | both, R2 | Reporting, business-hours SLA, staff attachments, ClamAV, full merge, presence | – | R1 live | – |

Overlap: C2 and C3 touch different files (only C2 edits `messages/*.json`); C1 and C3 both touch `queue.ts` (C3 merges main after C1); S2 and S3 share only one line in `server/app.js`; `e2e/khaga-support.spec.ts` lands with whichever of C2 or C3 merges second.

### 10.2 Tests

| Layer | Chat | SOP |
|---|---|---|
| Security | Bad/stale/unknown-`kid` signatures, rotated key accepted, oversize body; `files/url` refuses another workspace's or a draft file; members never see `staff_email`, `staff_ref` or notes; sniff mismatch 415; SVG/HTML refused; EXIF stripped; attachment headers; Origin from `support.` refused | Same signature cases; `/api/cs/*` 404 without `cs_agents`, 403 `mfa_required` without MFA; TOTP window and recovery codes; Origin from `app.` refused; no secrets in HTML/JSON; no bodies in logs |
| Tenancy | Cross-tenant rows for every new route; `rls-sweep` with new tables; drafts invisible to admins; attached files visible to owner/admin; workspace deletion removes rows and objects and emits the event | Internal tickets API and CSV never return cs rows and vice versa; tester endpoints unchanged; redaction on `workspace.deleted` |
| Durability | Message and outbox commit together; trigger enqueues once; per-thread lane order; timeout then redelivery is a no-op; 8 failures → `failed`, shown in Health, never auto-cleared; `changes` paging; concurrent first send; stuck-thread hand-off | Reply and outbox commit together; two pollers never send twice; backoff; "Not delivered" and Retry; catch-up fills a gap; duplicate inbound no-op; out-of-order sorted |
| Contract | `test-vectors.json` | Same |
| E2E | Ask → hand-off → stub SOP verifies signature → signed staff reply → member sees it → solved → CSAT; annotation capture → masked screenshot → card → send | Signed `ticket.created` → agent reply → stub chat receives signed event → delivered mark |

Gates: chat `typecheck`, `lint`, `test:all:local`, `build`, `graphify update .`; SOP `npm test` from a clean worktree.

### 10.3 Rollout

1. S1 deploy; check redirect and sign-in on the new domain.
2. S2 deploy dark (no link secrets → 503 `link_disabled`; no agents).
3. C1 deploy with `KHAGA_SUPPORT_ENABLED=false` and a workspace allowlist (or an entitlement flag if `src/lib/billing/entitlements.ts` supports it).
4. C3 deploy with `SUPPORT_LINK_ENABLED=false`.
5. Generate two 32-byte secrets, set them on both services; SOP Link health → **Test connection**.
6. S3 deploy; add agents; they enrol MFA.
7. C2 deploy; enable for internal and demo workspaces; dogfood 1 week, including a forced outage (stop SOP 10 min, confirm the outbox drains) and screenshot redaction checks.
8. Enable for all workspaces.

Rollback: `KHAGA_SUPPORT_ENABLED=false` hides the Support row; the link switches pause delivery without loss; migrations are additive.

## 11. Open questions for the owner

1. **Third chat PR** becomes the support link (C3) and the console Support inbox is dropped? *Recommended: yes.*
2. **Requester details to SOP:** name, email and workspace role, never phone. *Recommended: yes.*
3. **Agent MFA:** TOTP now, SSO later. *Recommended: TOTP in R1.*
4. **New dependency `modern-screenshot`** (lazy-loaded) for element screenshots. *Recommended: approve.*
5. **Screenshot masking** of all customer-content regions, no member override in R1. *Recommended: yes.*
6. **Attachment limits** as in §3. *Recommended: as listed.*
7. **Malware:** R1 sniffing + re-encoding + download-only + "Not scanned" badge; ClamAV in R2. *Recommended: accept.*
8. **Retention:** drafts 30 days; attachments 12 months after close; ticket text 24 months then redacted. *Recommended: as listed.*
9. **Default SLA (first / next response):** urgent 1 h / 2 h, high 4 h / 8 h, normal 8 h / 24 h, low 24 h / 48 h. *Recommended: start with these.*
10. **CSAT scale:** Good/Bad + comment. *Recommended: yes.*
11. **Closed tickets:** auto-close 4 days after solved; later replies open a linked follow-up. *Recommended: yes.*
12. **Name shown to customers:** "Asha · Bodhinox Support" (first name only). *Recommended: yes.*
13. **Agent grant** separate from SOP admin. *Recommended: yes.*
14. **Owner decision 4:** server-side drafts per member. *Recommended: confirm.*

## 12. Owner additions (2026-12-07): admin module, assignment, team page, customer status

Owner approved every recommended answer in §11 (Q1–Q14) on 2026-12-07 and asked for the following, all R1.

### 12.1 Who is who in the SOP app

| Role | Where they work | Can do |
|---|---|---|
| Support admin (`cs_agents.role = admin`, also leads) | **Admin page** `/admin` → new **Customer tickets** module | See every customer ticket and the stats; assign, reassign, change priority and queue; manage agents, macros, SLA |
| Support team member (`cs_agents.role = agent`) | **Team page** → new **Customer tickets** page (`/support`), separate from the internal testing pages and tickets | Work tickets assigned to them; reply, add internal notes, set pending, on hold or solved; reassign one of their tickets to another member |

SOP users without a `cs_agents` row see neither page. Internal testing tickets (BUG-/FEAT-) stay where they are and never mix with customer tickets (CS-).

### 12.2 Admin page: Customer tickets module

- **Own entry** in the admin sidebar, next to the existing modules, with a badge for new unassigned tickets.
- **Stats strip** (live, 15 s refresh): New (unassigned), Open, Pending on customer, On hold, Breaching SLA, Solved today, median first response (7 days), CSAT % (30 days), and a per-member row: open tickets, breaching, solved this week.
- **Ticket table** with saved views: Unassigned, All open, Breaching, Pending, Solved, By member. Filters: status, priority, queue, assignee, workspace, tag, date. Search by key, requester email or text. Columns: key, subject, workspace, requester, priority, status, assignee, SLA chip, last update.
- **Ticket page** (shared with the team page): conversation with annotation and file cards, context panel, timeline of every event (created, assigned, reassigned with reason, status, notes, views).

### 12.3 How the admin assigns a ticket

1. A new ticket from Khaga Support arrives as **New, unassigned** in the queue picked by its topic; the admin's Customer tickets badge and the Unassigned view count go up.
2. The admin assigns it in one of three places:
   - the **Assign** button on a row in the Unassigned view: a picker lists active members with their current open count, breaching count and an "away" tag, so the admin can balance load;
   - **bulk assign**: tick several rows → Assign to → member;
   - the **Assignee** field on the ticket page.
3. Assigning sets `assignee_id`, moves the ticket from New to **Open**, writes a `cs_events` row (`assign`, from → to, by whom), checks `version` (a stale page gets 409 "updated by X, reload"), and:
   - puts the ticket in the member's **My tickets** with an "Assigned to you" badge and tab-title count on the team page;
   - queues the `ticket.assigned` link event so the customer is told (12.5).
4. Optional later (R2): auto-assign round robin per queue, skipping away members.

### 12.4 Team page: Customer tickets

- **Views:** My tickets (default), Unassigned in my queues (members may self-assign; R1 on), Solved by me.
- **Work a ticket:** public reply or internal note (composer tabs), macros, tags, priority suggestion, statuses **Pending** (waiting on the customer), **On hold**, **Solved**.
- **Reassign:** a member can hand one of their tickets to another active member: pick the member, enter a **required reason** (internal, never sent to the customer). This writes a `reassign` event with the reason, notifies the new member, tells the admin view, and sends `ticket.assigned` to the customer with the new first name. Admins and leads can reassign any ticket.
- **Solve:** marking Solved records `solved_at`, shows the result on the admin page immediately (status, who solved it, time to resolve), and sends `ticket.status` + `csat.requested` to the customer.

### 12.5 What the customer sees (Khaga Support thread + notifications)

Each step adds a **status message** in the customer's Khaga Support thread, updates the ticket chip in the thread header (`CS-0042 · In queue / Assigned / Waiting on you / Resolved`), and creates an **in-app notification** for the requester through the existing notifications (`src/lib/notifications/emit.ts`, unread badge via `use-unread-notifications`):

| Event | Thread message | Notification |
|---|---|---|
| `ticket.created` acknowledged by SOP | "We've received your request. Ticket CS-0042 is in the queue." | "Ticket CS-0042 is in the queue" |
| `ticket.assigned` | "Asha from Bodhinox Support is handling your ticket." (reassign: "Ravi from Bodhinox Support is now handling your ticket.") | "Asha is handling CS-0042" |
| `staff.message.created` | the reply | "New reply on CS-0042" |
| `ticket.status` pending | "We're waiting for your reply." | "CS-0042 needs your reply" |
| `ticket.status` solved + `csat.requested` | "Your ticket was resolved." + rating card | "CS-0042 resolved" |
| `ticket.status` closed | "This ticket is closed. Reply to open a follow-up." | – |

Status messages are `kind = system` rows written by the inbound link definers in the same transaction as the projection update, so a repeated event adds nothing. Notifications go only to the requester (never to teammates who can read the thread), carry no message text, and link to the Support panel. Owners and admins reading a teammate's thread see the same status messages.

### 12.6 Contract and data-model deltas

- New SOP → chat event `ticket.assigned` `{agent_ref, display_name}` (first name shown; reason never sent). `ticket.created` gets an acknowledgement event `ticket.queued` `{ticket_key, queue}` from SOP, which sets `ticket_key` in chat.
- SOP: `cs_events.kind` adds `reassign` (with `detail.reason`); `cs_agents` adds `away bool`; an `cs_agent_queues(user_id, queue_id)` table for "my queues"; a per-user `cs_seen` marker for badges.
- Chat: `support_messages.kind` adds `system`; `support_conversations` adds `assignee_name`; notification type `support.update` added to the notifications emitter and its preferences.
- PR mapping: SOP admin module and team page are in **S3** (split S3a admin module + stats, S3b team page, which can run in parallel after S2); assignment and reassign APIs in **S2**; customer status messages and notifications in **C3** (link receive) and **C2** (thread chip and status rendering).

### 12.7 Tests added

- Assign and reassign: only admins/leads assign any ticket; a member reassigns only their own; reason required; `version` conflict returns 409; the events and the outbound `ticket.assigned` commit together.
- Separation: the team page and admin module never show internal tickets, and the internal pages never show CS tickets.
- Customer side: each inbound event writes exactly one system message and one notification (idempotent on `event_id`); only the requester is notified; notifications carry no message text; the thread chip matches `ticket_status`.
- E2E: ticket created → admin assigns → customer sees "Asha is handling" and a notification → member reassigns → customer sees the new name → solved → admin page shows Solved → customer sees Resolved and rates it.

## 13. Ticket stats in the Bodhinox Connect super admin (owner, 2026-12-07)

- The platform console on app.bodhinoxconnect.in (super admin) gets a read-only **Customer tickets** card on the platform overview plus a page `/platform/support`: the same headline stats as the SOP admin strip (New unassigned, Open, Pending on customer, On hold, Breaching SLA, Solved today, median first response 7 days, CSAT % 30 days), per-workspace counts, and a list of tickets (key, workspace, status, priority, assignee first name, age) with an **Open in Support** link to `https://support.bodhinoxconnect.in/support/tickets/<key>`.
- **No assignment, reply or status change in the console.** All assignment happens in the SOP app.
- Source: chat calls SOP server-to-server `POST /link/v1/stats` (HMAC like §2, signed by chat with its outbound secret, SOP verifies) and caches the answer 60 s. The ticket list comes from chat's own projection (`support_conversations.ticket_key, ticket_status, assignee_name`). If the link is down, the card shows the projection counts with a "Live stats unavailable" note.
- Access: platform console roles only (existing console auth and `platform_audit_log` for page views); never visible to workspace members.
- PR mapping: SOP `/link/v1/stats` in **S2**; chat console card and page in **C3**.
