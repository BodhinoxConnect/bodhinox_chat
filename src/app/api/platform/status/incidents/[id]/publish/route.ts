// POST /api/platform/status/incidents/:id/publish - { version, notify }: shows a draft on /status and in the app, and with notify
// queues one email per confirmed subscriber in the same transaction. 200 { incident }; 409 stale_version / incident_not_draft.
import { parseIncidentPublish, publishIncident } from '@/lib/platform/status-page';
import { statusWrite } from '../../../_lib/write';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return statusWrite(request, (await params).id, parseIncidentPublish,
    async (admin, id, input) => ({ incident: await publishIncident(admin, id, input) }));
}
