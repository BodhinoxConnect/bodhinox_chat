// PUT /api/platform/status/incidents/:id - { version, title, components, impact, startedAt?, body }: changes a draft. 200 { incident }.
// DELETE - { version }: discards a draft. 200 { ok }. Both: 404 unknown_incident; 409 stale_version / incident_not_draft.
import { discardIncident, parseIncidentDiscard, parseIncidentEdit, saveIncident } from '@/lib/platform/status-page';
import { statusWrite } from '../../_lib/write';

type Params = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Params) {
  return statusWrite(request, (await params).id, parseIncidentEdit,
    async (admin, id, { version, ...draft }) => ({ incident: await saveIncident(admin, draft, { id, version }) }));
}

export async function DELETE(request: Request, { params }: Params) {
  return statusWrite(request, (await params).id, parseIncidentDiscard, async (admin, id, { version }) => {
    await discardIncident(admin, id, version);
    return { ok: true };
  });
}
