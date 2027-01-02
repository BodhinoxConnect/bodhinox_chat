// Backlog 290: what a public API call asked for, in the words of the request log. From the method and route template only.
const ACTIONS = {
  'POST /api/v1/contacts/lookup': 'read',
  'POST /api/v1/token': 'token',
  'POST /api/v1/messages/prepare': 'prepareMessage',
  'POST /api/v1/conversations/:id/messages/prepare': 'prepareMessage',
  'POST /api/v1/messages': 'sendMessage',
  'POST /api/v1/conversations/:id/messages': 'sendMessage',
  'POST /api/v1/broadcasts/prepare': 'prepareCampaign',
  'POST /api/v1/broadcasts': 'sendCampaign',
  'POST /api/v1/broadcasts/:id/recipients': 'sendCampaign',
  'POST /api/v1/contacts/:id/flows': 'startFlow',
  'POST /api/v1/calls/permissions/request': 'askCall',
} as const;

export type LogAction = (typeof ACTIONS)[keyof typeof ACTIONS] | 'change';

export function logAction(method: string, route: string): LogAction {
  return method === 'GET' ? 'read' : ACTIONS[`${method} ${route}` as keyof typeof ACTIONS] ?? 'change';
}
