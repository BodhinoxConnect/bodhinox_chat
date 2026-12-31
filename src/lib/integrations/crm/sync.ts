// The crm.sync job (v2.1-d): checks the ids and hands the work to its kind. Kinds that are not built yet are ignored.
// chat_log and ai_summary (v2.1-i) do nothing at all, not even a log row, while CRM_CHAT_LOG_ENABLED is off.
// call_log (v2.1-j) does nothing at all while WHATSAPP_CALLING_ENABLED is off; logCallToCrm reads its own switches.
// left-b: contact_update, the pages of "Send existing contacts" and the contacts they queued do nothing at all while CRM_BACKFILL_ENABLED is off.
import { runBackfillPage } from './backfill';
import { logCallToCrm } from './call-log';
import { logChatToCrm } from './chat-log';
import { crmBackfillEnabled, crmChatLogEnabled } from './config';
import { writeChatLink } from './chat-link';
import { crmWorkerTx } from './connection';
import { CRM_BACKFILL_KIND, isCrmProvider, type CrmConnectionStatus } from './providers';
import { pushContact } from './push-contact';
import { pushProposal } from './push-proposal';
import { pushContactUpdate } from './push-update';
import { refreshRecord } from './record-refresh';
import { crmAvailable } from './registry';
import type { JobTurn } from './sync-queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface ConnectionRow {
  provider: string; status: CrmConnectionStatus; push_new_contacts: boolean; field_map: unknown; log_chats: boolean; log_ai_summaries: boolean;
}

export async function handleCrmSyncJob(accountId: string, payload: Record<string, unknown>, turn: JobTurn): Promise<void> {
  const { connectionId, subjectId, kind } = payload;
  // Contact erasure empties the payload of finished jobs.
  if (typeof connectionId !== 'string' || !UUID.test(connectionId) || typeof subjectId !== 'string' || !UUID.test(subjectId)) return;
  if ((kind === 'contact_update' || kind === CRM_BACKFILL_KIND || payload.backfill === true) && !crmBackfillEnabled()) return;
  // v3.4-e: reads every switch itself, because a proposal that is not sent goes back to waiting.
  if (kind === 'ai_update') return pushProposal({ accountId, connectionId, proposalId: subjectId, turn });
  const row = await crmWorkerTx(accountId, async (tx) => (await tx.$queryRaw<ConnectionRow[]>`SELECT provider, status, push_new_contacts, field_map, log_chats, log_ai_summaries
    FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`)[0]);
  // Disconnected, or the provider is switched off: nothing is called and nothing is logged.
  if (!row || !isCrmProvider(row.provider) || !crmAvailable(row.provider)) return;
  if (kind === 'contact_push')
    await pushContact({ accountId, connectionId, contactId: subjectId, provider: row.provider, status: row.status, push: row.push_new_contacts || payload.manual === true,
      fieldMap: row.field_map, turn });
  else if (kind === 'record_refresh') await refreshRecord({ accountId, connectionId, linkId: subjectId, provider: row.provider, turn });
  else if (kind === 'chat_log' || kind === 'ai_summary') {
    if (!crmChatLogEnabled()) return;
    await logChatToCrm({ accountId, connectionId, provider: row.provider, status: row.status, kind, messageId: subjectId, turn,
      enabled: kind === 'chat_log' ? row.log_chats : row.log_ai_summaries });
  }
  else if (kind === 'call_log') await logCallToCrm({ accountId, connectionId, callId: subjectId, provider: row.provider, status: row.status, turn });
  else if (kind === 'contact_update') await pushContactUpdate({ accountId, connectionId, contactId: subjectId, provider: row.provider, status: row.status, turn });
  else if (kind === CRM_BACKFILL_KIND) await runBackfillPage({ accountId, connectionId, runId: subjectId, step: payload.step, status: row.status });
  else if (kind === 'chat_link') await writeChatLink({ accountId, connectionId, contactId: subjectId, provider: row.provider, status: row.status, turn });
}
