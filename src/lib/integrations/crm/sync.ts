// The crm.sync job (v2.1-d): checks the ids and hands the work to its kind. Kinds that are not built yet are ignored.
import { writeChatLink } from './chat-link';
import { crmWorkerTx } from './connection';
import { isCrmProvider, type CrmConnectionStatus } from './providers';
import { pushContact } from './push-contact';
import { refreshRecord } from './record-refresh';
import { crmAvailable } from './registry';
import type { JobTurn } from './sync-queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface ConnectionRow { provider: string; status: CrmConnectionStatus; push_new_contacts: boolean; field_map: unknown }

export async function handleCrmSyncJob(accountId: string, payload: Record<string, unknown>, turn: JobTurn): Promise<void> {
  const { connectionId, subjectId, kind } = payload;
  // Contact erasure empties the payload of finished jobs.
  if (typeof connectionId !== 'string' || !UUID.test(connectionId) || typeof subjectId !== 'string' || !UUID.test(subjectId)) return;
  const row = await crmWorkerTx(accountId, async (tx) => (await tx.$queryRaw<ConnectionRow[]>`SELECT provider, status, push_new_contacts, field_map
    FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`)[0]);
  // Disconnected, or the provider is switched off: nothing is called and nothing is logged.
  if (!row || !isCrmProvider(row.provider) || !crmAvailable(row.provider)) return;
  if (kind === 'contact_push')
    await pushContact({ accountId, connectionId, contactId: subjectId, provider: row.provider, status: row.status, push: row.push_new_contacts || payload.manual === true,
      fieldMap: row.field_map, turn });
  else if (kind === 'record_refresh') await refreshRecord({ accountId, connectionId, linkId: subjectId, provider: row.provider, turn });
  else if (kind === 'chat_link') await writeChatLink({ accountId, connectionId, contactId: subjectId, provider: row.provider, status: row.status, turn });
}
