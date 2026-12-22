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

  it('says what to change in a step that is set up in a way a website chat cannot run', () => {
    const of = (node_type: string, config: Record<string, unknown>) => validate(flow(), [START, { ...HI, node_type, config }])
      .filter((i) => i.severity === 'error' && i.node_key === 'hi').map((i) => i.message);
    const buttons = [{ reply_id: 'a', title: 'A', next_node_key: '' }];
    for (const [type, config, key] of [
      ['collect_input', { prompt_text: 'Number?', var_key: 'n', save_to: { target: 'contact_field', key: 'phone' } }, 'issueSavePhone'],
      ['collect_input', { prompt_text: 'Name?', var_key: 'n', on_success_actions: [{ type: 'add_tag', tag_id: 'x' }] }, 'issueOnSuccess'],
      ['send_buttons', { text: 'Pick', buttons, link_buttons: [{ title: 'Shop', url: 'https://shop.example.com' }] }, 'issueLinkButtons'],
      ['ai_reply', { goals: [{ type: 'share_link', url: 'https://shop.example.com' }] }, 'issueAiGoals'],
      ['ai_reply', { tasks: [{ text: 'Ask', save_to: { target: 'contact_field', key: 'email' } }] }, 'issueAiGoals'],
      ['send_media', { media_type: 'video', media_url: 'https://x.test/a.mp4' }, 'issueMediaType'],
    ] as const) {
      expect(of(type, config), key).toContain(t(key));
      expect(of(type, config).join(), key).not.toContain('is not available');
    }
  });

  it('refuses a text, question or other wording over 4000 characters; 4000 is fine', () => {
    const tooLong = t('issueTextTooLong', { max: 4000 });
    const of = (node_type: string, config: Record<string, unknown>) => validate(flow(), [START, { ...HI, node_type, config }])
      .filter((i) => i.message === tooLong).map((i) => i.severity);
    expect(of('send_message', { text: 'x'.repeat(4001) })).toEqual(['error']);
    expect(of('collect_input', { prompt_text: 'x'.repeat(4001), var_key: 'n' })).toEqual(['error']);
    expect(of('send_message', { text: 'x', alt_texts: ['x'.repeat(4001)] })).toEqual(['error']);
    expect(of('send_message', { text: 'x'.repeat(4000) })).toEqual([]);
  });

  it('warns that a PDF caption is not shown', () => {
    const pdf = { node_key: 'pdf', node_type: 'send_media', config: { media_type: 'document', caption: 'Our menu' } };
    expect(webchatIssues({ trigger_type: 'first_inbound_message', trigger_config: {} }, [pdf]))
      .toEqual([{ severity: 'warning', scope: 'node', node_key: 'pdf', field: 'caption', message: t('issueCaption') }]);
  });
});
