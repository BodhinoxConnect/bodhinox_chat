// Backlog 179: publishing a flow with the "Create ticket" action.
import { describe, expect, it } from 'vitest';
import { validateFlowForActivation, type FlowValidationContext } from './validate';

const TEAM = '11111111-1111-4111-8111-111111111111';
const good = { type: 'create_ticket', subject: 'Repair request', priority: 'normal' };
const problems = (action: object, context: FlowValidationContext = { ticketStep: true }) => validateFlowForActivation(
  { name: 'F', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start' } as Parameters<typeof validateFlowForActivation>[0], [
    { node_key: 'start', node_type: 'start', config: { next_node_key: 'act' } },
    { node_key: 'act', node_type: 'actions', config: { actions: [action], next_node_key: 'end' } },
    { node_key: 'end', node_type: 'end', config: {} },
  ] as Parameters<typeof validateFlowForActivation>[1], context).filter((i) => i.node_key === 'act').map((i) => [i.severity, i.field, i.message]);

describe('"Create ticket" at publish', () => {
  it('is taken with the switch on and refused without it', () => {
    for (const action of [good, { ...good, team_id: TEAM, priority: 'urgent' }]) expect(problems(action)).toEqual([]);
    for (const context of [{}, { ticketStep: false }]) expect(problems(good, context)).toEqual([['error', 'actions.0', 'Tickets in flows are not turned on']]);
  });
  it('asks for a fixed subject, so no answer of the customer is copied into the ticket', () => {
    for (const subject of ['', ' ', 'x'.repeat(201), '{{vars.what}}'])
      expect(problems({ ...good, subject }).filter(([severity]) => severity === 'error')).toEqual([['error', 'actions.0', 'Give the ticket a subject: plain text without variables, at most 200 characters']]);
  });
  it('refuses an unknown priority, team or setting', () => {
    for (const over of [{ priority: 'now' }, { team_id: 'x' }, { assigned_to: TEAM }]) expect(problems({ ...good, ...over })).toEqual([['error', 'actions.0', 'Complete the settings of this action.']]);
  });
});
