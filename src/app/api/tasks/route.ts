// GET  /api/tasks?scope=mine|all&id=&status=open|done|cancelled&deal_id=&conversation_id=&contact_id=&limit= — any member.
//   200 { tasks }. Default scope: mine (assigned to me, or unassigned and made by me). A task on a chat the member
//   cannot see is left out; the titles of deals come only with the area Deals.
// POST /api/tasks { title, note?, due_at?, remind_at?, assigned_to?, contact_id?, deal_id?, conversation_id?, message_id? }
//   Agents and above. A message sets its chat and a chat its contact; every link must be in this workspace and the chat
//   visible to the member. 201 { item }.
// 404 not_found while TASKS_ON_LEADS_ENABLED is off.
export const runtime = 'nodejs';

import { areaRole } from '@/lib/auth/custom-roles';
import { createLeadTask, listLeadTasks, withoutDealTitle } from '@/lib/tasks/core';
import { tasksOnLeadsEnabled } from '@/lib/tasks/flag';
import { appointmentErrorResponse, inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../appointments/_lib/http';

export async function GET(request: Request) {
  if (!tasksOnLeadsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const caller = await staffCaller(request, { min: 'viewer' });
    const params = new URL(request.url).searchParams;
    const value = (key: string) => params.get(key) || undefined;
    const tasks = await inTenantOpen(caller, (tx) => listLeadTasks(tx, caller.accountId, {
      mine: params.get('scope') === 'all' ? undefined : caller.userId,
      id: value('id'),
      status: value('status'),
      dealId: value('deal_id'),
      conversationId: value('conversation_id'),
      contactId: value('contact_id'),
      limit: value('limit') ? Number(value('limit')) : undefined,
    }));
    return json({ tasks: areaRole(caller, 'deals') ? tasks : tasks.map(withoutDealTitle) });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!tasksOnLeadsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const caller = await staffCaller(request, { min: 'agent', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json({ item: await inTenantOpen(caller, (tx) => createLeadTask(tx, caller.accountId, caller.userId, body)) }, 201);
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
