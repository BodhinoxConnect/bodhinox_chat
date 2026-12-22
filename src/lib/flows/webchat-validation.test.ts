import { describe, expect, it } from 'vitest';
import { getT } from '@/lib/i18n/translate';
import { validateFlowForActivation } from './validate';
import { webchatIssues } from './webchat-validation';

const t = getT('Flows.webchat');
const START = { node_key: 'start', node_type: 'start' as const, config: { next_node_key: 'hi' } };
const HI = { node_key: 'hi', node_type: 'send_message' as const, config: { text: 'Welcome', next_node_key: '' } };
const flow = (extra: Record<string, unknown> = {}) => ({ name: 'Hello', trigger_type: 'first_inbound_message' as const, trigger_config: {},
  entry_node_id: 'start', channel_scope: 'webchat' as const, ...extra });
type Args = Parameters<typeof validateFlowForActivation>;
const validate = (f: unknown, nodes: unknown[]) => validateFlowForActivation(f as Args[0], nodes as Args[1]);

describe('[left-e] publish checks of a website chat flow', () => {
  it('passes a plain greeting, and the same flow on WhatsApp gets no website chat issue', () => {
    expect(validate(flow(), [START, HI]).filter((i) => i.severity === 'error')).toEqual([]);
    expect(validate(flow({ channel_scope: 'whatsapp' }), [START, HI])).toEqual(validate(flow({ channel_scope: undefined }), [START, HI]));
  });

  it('names the step a website chat cannot run', () => {
    const issues = validate(flow(), [START, { ...HI, node_type: 'smart_delay', config: { next_node_key: '' } }]);
    expect(issues.some((i) => i.severity === 'error' && i.node_key === 'hi')).toBe(true);
  });

  it('refuses matching by meaning and an unknown pre-chat choice', () => {
    expect(validate(flow({ trigger_type: 'keyword', trigger_config: { match_type: 'intent', intent: 'refund' } }), [START, HI]).map((i) => i.message))
      .toContain(t('issueIntent'));
    expect(validate(flow({ trigger_config: { webchat_when: 'later' } }), [START, HI]).map((i) => i.message)).toContain(t('issueWhen'));
    for (const webchat_when of ['any', 'prechat_submitted'])
      expect(webchatIssues({ trigger_type: 'first_inbound_message', trigger_config: { webchat_when } }, [])).toEqual([]);
  });

  it('warns that a PDF caption is not shown', () => {
    const pdf = { node_key: 'pdf', node_type: 'send_media', config: { media_type: 'document', caption: 'Our menu' } };
    expect(webchatIssues({ trigger_type: 'first_inbound_message', trigger_config: {} }, [pdf]))
      .toEqual([{ severity: 'warning', scope: 'node', node_key: 'pdf', field: 'caption', message: t('issueCaption') }]);
  });
});
