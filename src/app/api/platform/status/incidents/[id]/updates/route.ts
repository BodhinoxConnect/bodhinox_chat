// POST /api/platform/status/incidents/:id/updates - { version, phase, impact, components, body, notify }: adds an update to a
// published incident; phase 'resolved' closes it. 200 { incident }; 409 stale_version / incident_not_open.
import { parseIncidentPost, postIncidentUpdate } from '@/lib/platform/status-page';
import { statusWrite } from '../../../_lib/write';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return statusWrite(request, (await params).id, parseIncidentPost,
    async (admin, id, input) => ({ incident: await postIncidentUpdate(admin, id, input) }));
}
