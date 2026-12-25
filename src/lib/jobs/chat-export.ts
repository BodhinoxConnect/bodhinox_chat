// The inbox.chat_export job and its expiry sweep (v3.0-f; the rules and the web side are in src/lib/inbox/chat-export.ts).
//
// inbox.chat_export (payload { exportId }) builds one file AS THE MEMBER WHO ASKED: their role is read again now, and
// every read of the chat runs in their tenant context, so visibility, hidden messages and masking are decided by the
// same code as in the browser. Messages are read in pages, each in its own short transaction. CSV and plain text are
// streamed into private storage; Excel is built in memory (at most XLSX_MAX_ROWS rows); with attachments the file is a
// zip holding the media and then the chat. Only media in this workspace's own private storage is read, never a stored
// web address. A failure is retried by the queue; on the last attempt the row is failed and nothing is left stored.
//
// When asked, one email goes to the member's own verified sign-in address with a link that needs sign-in. It is sent
// under an outbound intent and never repeated after an unclear result.
//
// inbox.chat_export_sweep (hourly, only for workspaces with something due, whatever the switch says) deletes files
// whose 24 hours are over and fails requests stuck for two hours. Logs carry categories only.
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { authEmailTransport } from '@/lib/auth/email';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getLocaleT, staffEmailLocale } from '@/lib/i18n/email-locale';
import {
  CHAT_EXPORT_JOB, CHAT_EXPORT_LINK_HOURS, CHAT_EXPORT_MAX_CALLS, CHAT_EXPORT_MAX_MEDIA_BYTES, CHAT_EXPORT_MAX_MEDIA_FILES, CHAT_EXPORT_MAX_MESSAGES,
  CHAT_EXPORT_PAGE, CHAT_EXPORT_SWEEP_JOB, ChatExportError, chatExportMail, chatExportRange, countExportMessages, exportShowsDeleted, newestWindowStart,
  openChatForExport, readExportCalls, readExportMessages, type ExportCursor, type ExportMessage, type ExportWindow, type OpenChat,
} from '@/lib/inbox/chat-export';
import {
  callLine, cellsToXlsx, chatExportContentType, chatExportHeader, chatTitle, csvRows, lineCells, mergeLines, messageLine, rangeLabel, safeMediaName,
  textHeader, textRows, truncatedNote, type ChatExportLine, type ChatFileExtension,
} from '@/lib/inbox/chat-export-format';
import { chatExportObjectKey, chatExportSink, deleteChatExportFile } from '@/lib/inbox/chat-export-storage';
import { chatExportV2Enabled, type ChatExportFormat } from '@/lib/inbox/chat-export-switch';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { ExportTooLargeError, StreamingZip } from '@/lib/jobs/workspace-export';
import { XLSX_MAX_ROWS } from '@/lib/reports/xlsx';
import { storageKey } from '@/lib/storage/policy';
import { getPrivateObject, isMissingObject, type PrivateObjectSink } from '@/lib/storage/server';

const SWEEP_INTERVAL_MS = 60 * 60_000;
const STATEMENT_TIMEOUT_MS = 25_000;
/** Stored sizes are trusted for the plan, but never past this much more than the limit. */
const MEDIA_BYTES_SLACK = 16 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADDRESS = /^[^\s@<>",;]{1,64}@[^\s@<>",;]{1,255}$/;

const asWorker = <T>(accountId: string, run: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, run, getWorkerPrisma());

const asMember = <T>(member: TenantContext, run: (tx: TenantTransaction) => Promise<T>) =>
  withTenant(member, async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
    return run(tx);
  }, getWorkerPrisma());

// ------------------------------------------------------------------ media

export interface MediaObject { key: string; contentType: string; bytes: number; name: string | null }
export interface MediaPlan {
  /** Files to put in the zip, oldest first, with their path in it. */
  files: { key: string; path: string }[];
  /** Attachments that are not in the zip. */
  skipped: number;
}

/** The object key of a message's file in this workspace's private chat media, or null: anything else is never read. */
export function ownMediaKey(accountId: string, mediaUrl: string | null): string | null {
  if (!mediaUrl?.startsWith('/api/media/object?')) return null;
  const params = new URLSearchParams(mediaUrl.slice(mediaUrl.indexOf('?') + 1));
  const key = params.get('key');
  if (params.get('bucket') !== 'chat-media' || !key) return null;
  try {
    // The storage rule itself: this account's folder, no '..', no odd characters.
    storageKey('chat-media', key, { accountId, role: 'owner' });
    return key;
  } catch {
    return null;
  }
}

/**
 * Which files go into the zip: the newest ones, until the next would pass the file or size limit. `urls` are the
 * messages' files, oldest first; one used twice counts once.
 */
export function planMedia(accountId: string, urls: readonly string[], objects: ReadonlyMap<string, MediaObject>, mask: boolean): MediaPlan {
  const distinct = [...new Set([...urls].reverse())];
  const chosen: MediaObject[] = [];
  let bytes = 0, full = false;
  for (const url of distinct) {
    const key = ownMediaKey(accountId, url);
    const object = key ? objects.get(key) : undefined;
    if (!object || full) continue;
    if (chosen.length >= CHAT_EXPORT_MAX_MEDIA_FILES || bytes + object.bytes > CHAT_EXPORT_MAX_MEDIA_BYTES) { full = true; continue; }
    chosen.push(object);
    bytes += object.bytes;
  }
  const files = chosen.reverse().map((object, i) => ({
    key: object.key, path: safeMediaName(i + 1, mask ? maskPhonesInText(object.name) ?? null : object.name, object.contentType),
  }));
  return { files, skipped: distinct.length - files.length };
}

async function mediaObjects(tx: TenantTransaction, accountId: string, keys: string[]): Promise<Map<string, MediaObject>> {
  const rows = keys.length ? await tx.$queryRaw<{ object_key: string; content_type: string; byte_size: bigint; original_name: string | null }[]>`
    SELECT object_key, content_type, byte_size, original_name FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket='chat-media' AND object_key = ANY(${keys}::text[]) AND deleted_at IS NULL` : [];
  return new Map(rows.map((r) => [r.object_key, { key: r.object_key, contentType: r.content_type, bytes: Number(r.byte_size), name: r.original_name }]));
}

/** Writes the planned files into the zip. Returns key -> path of those written; a file that is gone is left out. */
export async function writeMedia(zip: StreamingZip, accountId: string, files: MediaPlan['files']): Promise<Map<string, string>> {
  const written = new Map<string, string>();
  let total = 0;
  for (const file of files) {
    let body: ReadableStream<Uint8Array>;
    try {
      ({ body } = await getPrivateObject(storageKey('chat-media', file.key, { accountId, role: 'owner' })));
    } catch (error) {
      if (isMissingObject(error)) continue;
      throw error;
    }
    await zip.begin(file.path);
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > CHAT_EXPORT_MAX_MEDIA_BYTES + MEDIA_BYTES_SLACK) {
        await reader.cancel().catch(() => undefined);
        throw new ExportTooLargeError();
      }
      await zip.write(Buffer.from(value));
    }
    await zip.end();
    written.set(file.key, file.path);
  }
  return written;
}

// ------------------------------------------------------------------ the build

interface Run {
  conversation_id: string; requested_by: string; format: ChatExportFormat; range_from: string | null; range_to: string | null;
  timezone: string; include_media: boolean; email_requested: boolean;
}
interface Built { messages: number; calls: number; media: number; skipped: number; truncated: boolean; chat: OpenChat }

/** The window's messages page by page, never more than `max`: one that arrives during the build may be left out. */
async function* messagePages(member: TenantContext, conversationId: string, window: ExportWindow, max: number): AsyncGenerator<ExportMessage[]> {
  let after: ExportCursor | null = null;
  for (let left = max; left > 0;) {
    const limit = Math.min(CHAT_EXPORT_PAGE, left);
    const page: ExportMessage[] = await asMember(member, (tx) => readExportMessages(tx, member.accountId, conversationId, window, { after, limit }));
    if (page.length) yield page;
    if (page.length < limit) return;
    left -= page.length;
    const last = page[page.length - 1];
    after = { at: last.cursor_at, id: last.id };
  }
}

/** Builds the file into `sink` (finish and abort are the caller's). */
async function buildChatExport(member: TenantContext, run: Run, sink: PrivateObjectSink): Promise<Built> {
  const { accountId } = member;
  const conversationId = run.conversation_id;
  const range = chatExportRange(run.range_from, run.range_to, run.timezone);
  // An Excel sheet also holds the calls and the note.
  const max = run.format === 'xlsx' ? Math.min(CHAT_EXPORT_MAX_MESSAGES, XLSX_MAX_ROWS - CHAT_EXPORT_MAX_CALLS - 1) : CHAT_EXPORT_MAX_MESSAGES;
  const plan = await asMember(member, async (tx) => {
    const chat = await openChatForExport(tx, member, conversationId);
    const window: ExportWindow = { start: range.start, end: range.end, hiddenFiltered: chat.hiddenFiltered };
    const truncated = await countExportMessages(tx, accountId, conversationId, window, max) > max;
    if (truncated) window.first = await newestWindowStart(tx, accountId, conversationId, window, max);
    return {
      chat, window, truncated,
      showDeleted: await exportShowsDeleted(tx, accountId, conversationId, window),
      calls: (await readExportCalls(tx, accountId, conversationId, { ...range, firstAt: window.first?.at })).map(callLine),
    };
  });
  const { chat, window, truncated, showDeleted } = plan;

  const zip = run.include_media ? new StreamingZip(sink) : null;
  let written = new Map<string, string>();
  let skipped = 0;
  if (zip) {
    // The files go in first, so the chat names exactly the ones that are there.
    const urls: string[] = [];
    for await (const page of messagePages(member, conversationId, window, max)) for (const row of page) if (row.media_url) urls.push(row.media_url);
    const keys = [...new Set(urls.map((url) => ownMediaKey(accountId, url)).filter((key) => key !== null))];
    const media = planMedia(accountId, urls, await asMember(member, (tx) => mediaObjects(tx, accountId, keys)), chat.mask);
    written = await writeMedia(zip, accountId, media.files);
    skipped = media.skipped + media.files.length - written.size;
    await zip.begin(`chat.${run.format}`);
  }
  const write = (text: string) => (zip ? zip.write(text) : sink.write(Buffer.from(text, 'utf8')));
  const attachment = (row: ExportMessage) => {
    if (!zip) return undefined;
    const key = ownMediaKey(accountId, row.media_url);
    return (key && written.get(key)) || 'yes (not included)';
  };

  const cellOptions = { timeZone: run.timezone, showDeleted };
  const sheet: string[][] = [];
  const emit = async (lines: ChatExportLine[]) => {
    if (run.format === 'txt') return write(textRows(lines, run.timezone));
    const rows = lines.map((line) => lineCells(line, cellOptions));
    if (run.format === 'csv') return write(csvRows(rows));
    for (const row of rows) sheet.push(row);
  };
  if (run.format === 'txt') await write(textHeader({ title: chatTitle(chat.name), rangeLabel: rangeLabel(run.range_from, run.range_to), timeZone: run.timezone }));
  if (run.format === 'csv') await write(csvRows([chatExportHeader(showDeleted)]));

  let messages = 0;
  let calls = plan.calls;
  for await (const page of messagePages(member, conversationId, window, max)) {
    messages += page.length;
    const until = new Date(page[page.length - 1].created_at).getTime();
    const later = calls.findIndex((call) => new Date(call.at).getTime() >= until);
    const now = later === -1 ? calls : calls.slice(0, later);
    calls = later === -1 ? [] : calls.slice(later);
    await emit(mergeLines(page.map((row) => messageLine(row, { mask: chat.mask, attachment: attachment(row) })), now));
  }
  await emit(calls);
  const note = truncated ? truncatedNote(max) : undefined;
  if (run.format === 'xlsx') {
    const bytes = Buffer.from(await cellsToXlsx(sheet, { showDeleted, truncatedNote: note }));
    await (zip ? zip.write(bytes) : sink.write(bytes));
  } else if (note) await write(run.format === 'csv' ? csvRows([[note]]) : `${note}\n`);
  await zip?.close();
  return { messages, calls: plan.calls.length, media: written.size, skipped, truncated, chat };
}

// ------------------------------------------------------------------ the job

async function markFailed(accountId: string, exportId: string, error: string): Promise<void> {
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET status='failed', error=${error}, finished_at=now()
    WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid AND status IN ('queued','running')`);
}

/** Marks the stored file ready for 24 hours; false when the row left 'running' meanwhile. */
async function markReady(accountId: string, exportId: string, key: string, built: Built, byteSize: number): Promise<boolean> {
  const marked = await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET status='ready', object_key=${key}, masked=${built.chat.mask},
    includes_hidden=${!built.chat.hiddenFiltered}, message_count=${built.messages}, call_count=${built.calls}, media_count=${built.media},
    media_skipped=${built.skipped}, truncated=${built.truncated}, byte_size=${byteSize}, error=NULL, finished_at=now(),
    expires_at=now() + make_interval(hours => ${CHAT_EXPORT_LINK_HOURS}::int)
    WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid AND status='running'`);
  if (marked !== 0) return true;
  // Closed by the sweep or an erasure, or gone. Remove the file unless another run of this job already made it ready.
  const now = await asWorker(accountId, (tx) => tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM chat_exports WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid`);
  if (now[0]?.status !== 'ready') await removeFailedFile(accountId, exportId, key);
  return false;
}

/** The file of a failed export. A failed delete keeps the key on the row, so the sweep tries again. */
async function removeFailedFile(accountId: string, exportId: string, key: string): Promise<void> {
  try {
    await deleteChatExportFile(accountId, key);
    await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET object_key=NULL
      WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid AND status='failed'`);
  } catch {
    console.error('[chat-export] file of a failed export left for the sweep');
  }
}

export async function runChatExportJob(accountId: string, payload: Record<string, unknown>,
  attempt: { attempts: number; maxAttempts: number } = { attempts: 1, maxAttempts: 1 }): Promise<void> {
  const exportId = typeof payload.exportId === 'string' && UUID.test(payload.exportId) ? payload.exportId : null;
  if (!exportId) throw new Error('Invalid chat export job');
  const claimed = await asWorker(accountId, (tx) => tx.$queryRaw<Run[]>`
    UPDATE chat_exports SET status='running' WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid AND status IN ('queued','running')
    RETURNING conversation_id::text AS conversation_id, requested_by::text AS requested_by, format, to_char(range_from,'YYYY-MM-DD') AS range_from,
      to_char(range_to,'YYYY-MM-DD') AS range_to, timezone, include_media, email_requested`);
  const run = claimed[0];
  if (!run) return; // Already finished, failed, expired or gone.
  if (!chatExportV2Enabled()) return markFailed(accountId, exportId, 'switch_off');

  const extension: ChatFileExtension = run.include_media ? 'zip' : run.format;
  const key = chatExportObjectKey(accountId, exportId, extension);
  let sink: PrivateObjectSink | null = null;
  let stored = false;
  try {
    const membership = await asWorker(accountId, (tx) => tx.$queryRaw<{ role: AccountRole }[]>`
      SELECT role::text AS role FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${run.requested_by}::uuid`);
    const role = membership[0]?.role;
    if (!role || !hasMinRole(role, 'agent')) return await markFailed(accountId, exportId, 'no_access');
    sink = chatExportSink(accountId, key, chatExportContentType(extension));
    const built = await buildChatExport({ accountId, userId: run.requested_by, role, clientIp: null }, run, sink);
    // Named on the row before it is stored: from here on the sweep can find the file, whatever happens to this worker.
    const named = await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET object_key=${key}
      WHERE account_id=${accountId}::uuid AND id=${exportId}::uuid AND status='running'`);
    if (!named) return await sink.abort().catch(() => undefined);
    const size = await sink.finish();
    stored = true;
    if (!(await markReady(accountId, exportId, key, built, size))) return;
  } catch (error) {
    if (!stored) await sink?.abort().catch(() => undefined);
    if (error instanceof ChatExportError && error.code === 'not_found') return markFailed(accountId, exportId, 'no_access');
    if (error instanceof ExportTooLargeError) return markFailed(accountId, exportId, 'too_large');
    // Category only: errors can carry SQL or storage details.
    console.error('[chat-export] build failed', { format: run.format, attempt: attempt.attempts });
    if (attempt.attempts >= attempt.maxAttempts) {
      await markFailed(accountId, exportId, 'build_failed');
      if (stored) await removeFailedFile(accountId, exportId, key);
    }
    throw error;
  }
  if (run.email_requested) await emailChatExport(accountId, exportId, run.requested_by);
}

/** The email's words and link. Names no customer and holds nothing from the chat. */
export function chatExportEmail(exportId: string, origin: string, locale: Parameters<typeof getLocaleT>[0]): { subject: string; text: string } {
  const t = getLocaleT(locale, 'Inbox.chatExport');
  const link = new URL(`/api/chat-exports/${exportId}/download`, origin).toString();
  return { subject: t('email.subject'), text: `${t('email.body')}\n\n${link}\n\n${t('email.footer')}\n` };
}

/**
 * Emails the link once to the member's own verified address, read now. The file is ready in the app either way, so
 * every failure is logged by category and swallowed; an unclear send is never repeated.
 */
export async function emailChatExport(accountId: string, exportId: string, userId: string): Promise<void> {
  const skipped = (reason?: string) => asWorker(accountId, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,NULL,'conversation.export_email_skipped',${exportId},${JSON.stringify({ recipient: userId, reason })}::jsonb)`);
  try {
    const mail = chatExportMail();
    if (!mail) {
      // Web offered the email but this worker cannot send it.
      console.error('[chat-export] ready email', { outcome: 'not_configured' });
      await skipped('not_configured');
      return;
    }
    const { recipient, languages } = await asWorker(accountId, async (tx) => ({
      recipient: (await tx.$queryRaw<{ email: string; role: AccountRole }[]>`SELECT * FROM crm_chat_export_recipient(${userId}::uuid)`)[0],
      languages: (await tx.$queryRaw<{ language: string | null; workspace_language: string | null }[]>`
        SELECT mp.language, a.default_language AS workspace_language FROM accounts a
        LEFT JOIN member_preferences mp ON mp.account_id=a.id AND mp.user_id=${userId}::uuid WHERE a.id=${accountId}::uuid`)[0],
    }));
    if (!recipient || !hasMinRole(recipient.role, 'agent') || !ADDRESS.test(recipient.email)) {
      await skipped();
      return;
    }
    const message = chatExportEmail(exportId, mail.origin, staffEmailLocale(languages?.language, languages?.workspace_language));
    await dispatchOnce(accountId, `chat-export-email:${exportId}`, async () => {
      const transport = authEmailTransport();
      try {
        await transport.sendMail({ from: mail.sender, to: recipient.email, ...message });
      } finally {
        transport.close();
      }
      return { sent: true };
    });
  } catch (error) {
    console.error('[chat-export] ready email', { outcome: error instanceof UncertainDispatchError ? 'unclear' : 'failed' });
  }
}

// ------------------------------------------------------------------ sweep

let lastSweepSchedule = Number.NEGATIVE_INFINITY;

/** Queues one sweep per workspace with something to expire or fail, at most hourly; returns how many. */
export async function scheduleChatExportSweeps(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastSweepSchedule < SWEEP_INTERVAL_MS) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_with_chat_exports_due()`;
  const slot = Math.floor(now / SWEEP_INTERVAL_MS);
  for (const { account_id } of accounts)
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${CHAT_EXPORT_SWEEP_JOB},${account_id}::uuid,'{}'::jsonb,${`chat-export-sweep:${account_id}:${slot}`},2)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  lastSweepSchedule = now;
  return accounts.length;
}

/**
 * Deletes files past their time, fails stuck requests, and deletes a file a failed export still names two hours later (its
 * own delete failed, or its worker stopped before it). The file goes first: a failed delete leaves the row for the next
 * sweep. One that fails does not hold up the others; the job then ends as failed, so it is tried again.
 */
export async function runChatExportSweep(accountId: string): Promise<{ failed: number; expired: number }> {
  const due = await asWorker(accountId, (tx) => tx.$queryRaw<{ id: string; status: string; object_key: string | null; format: ChatExportFormat; include_media: boolean }[]>`
    SELECT id::text AS id, status, object_key, format, include_media FROM chat_exports
    WHERE account_id=${accountId}::uuid AND ((status='ready' AND expires_at <= now())
      OR (status IN ('queued','running') AND created_at < now() - interval '2 hours')
      OR (status='failed' AND object_key IS NOT NULL AND finished_at < now() - interval '2 hours'))
    ORDER BY created_at LIMIT 500`);
  let failed = 0, expired = 0, errors = 0;
  for (const row of due) {
    try {
      if (row.status === 'ready') {
        await deleteChatExportFile(accountId, row.object_key ?? chatExportObjectKey(accountId, row.id, row.include_media ? 'zip' : row.format));
        expired += await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET status='expired', object_key=NULL
          WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='ready'`);
      } else if (row.status === 'failed') {
        await deleteChatExportFile(accountId, row.object_key!);
        await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET object_key=NULL
          WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='failed'`);
      } else {
        // Failed first, so a build still going finds the row closed and removes its own file; then a file whose worker
        // stopped before it could mark the row. The row keeps the key, so a later sweep looks once more.
        const closed = await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE chat_exports SET status='failed', error='timed_out', finished_at=now()
          WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status IN ('queued','running')`);
        failed += closed;
        if (closed) await deleteChatExportFile(accountId, chatExportObjectKey(accountId, row.id, row.include_media ? 'zip' : row.format))
          .catch(() => console.error('[chat-export] file of a stuck export not deleted'));
      }
    } catch {
      errors += 1;
    }
  }
  if (errors) {
    console.error('[chat-export] expired files not deleted', { count: errors });
    throw new Error('Chat export sweep incomplete');
  }
  return { failed, expired };
}

/** Worker entry for both job types. */
export async function handleChatExportJob(accountId: string, type: string, payload: Record<string, unknown>,
  attempt: { attempts: number; maxAttempts: number }): Promise<void> {
  if (type === CHAT_EXPORT_JOB) return runChatExportJob(accountId, payload, attempt);
  if (type === CHAT_EXPORT_SWEEP_JOB) {
    await runChatExportSweep(accountId);
    return;
  }
  throw new Error('Unsupported chat export job type');
}
