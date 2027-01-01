// v2.3-g: the flow editor on Messenger: what the pickers offer, the step forms' limits and texts, the phone, and the
// advice before the first flow goes live. Static markup with the English texts; the version bar runs in the hook runner.
import React, { type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown> }));
vi.mock('@/lib/auth/client', async (original) => ({
  ...(await original<typeof import('@/lib/auth/client')>()), authFetch: vi.fn(async () => new Response('{}', { status: 503 })),
}));
vi.mock('./palette', async (original) => ({ ...(await original<object>()), useWorkspaceCapabilities: () => ({ payments: true }) }));
vi.mock('./flow-editor-state', async (original) => ({
  ...(await original<typeof import('./flow-editor-state')>()), useFlowEditor: () => h.editor, useOptionalFlowEditor: () => h.editor,
}));
vi.mock('@/components/ui/select', () => {
  const Open = ({ children }: { children?: React.ReactNode }) => <div>{typeof children === 'function' ? null : children}</div>;
  return { Select: Open, SelectContent: Open, SelectGroup: Open, SelectItem: Open, SelectLabel: Open, SelectTrigger: Open, SelectValue: () => null };
});

import { MESSENGER_REFUSED_ACTIONS } from '@/lib/flows/stage5-validation';
import { FLOW_ACTION_TYPES } from '@/lib/flows/types';
import { withFirstMessage } from './first-message';
import { defaultSection, nodeTypesForScope, triggerTypesForScope, type BuilderState } from './flow-editor-state';
import { PhoneBubble } from './flow-preview';
import { actionPickerGroups } from './forms/actions-form';
import { NodeConfigForm } from './forms/node-config-form';
import { PhoneFrame, phoneChannelOf, phoneSubtitleKey } from './phone-frame';
import { blurbKey, type BuilderNode } from './shared';
import { KeywordTriggerFields } from './trigger-fields';
import { triggerPickerGroups } from './triggers/trigger-stack';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={(error) => { if (error.code === 'MISSING_MESSAGE') throw error; }}>{node}</NextIntlClientProvider>,
).replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
const editor = (channelScope: string) => {
  h.editor = { channelScope, flow: { id: 'f1' }, issues: [], nodeTypes: [], extraSteps: false, stepOptions: false, sendFailurePath: true,
    state: { nodes: [], entry_node_id: null, trigger_type: 'keyword', trigger_config: {}, extra_triggers: [] } };
};
const form = (node_type: BuilderNode['node_type'], config: Record<string, unknown>) =>
  render(<NodeConfigForm node={{ node_key: 'n1', node_type, config }} allNodes={[]} showAdvanced={false} onUpdateConfig={() => {}} />);
const rows = (count: number) => [{ title: '', rows: Array.from({ length: count }, (_, i) => ({ reply_id: `r${i}`, title: `Option ${i}`, next_node_key: '' })) }];

beforeEach(() => editor('messenger'));

describe('what a Messenger flow can use', () => {
  it('opens in its own section and offers only the steps and triggers of the table', () => {
    expect(defaultSection('messenger')).toBe('messenger');
    const steps = nodeTypesForScope('messenger', true);
    for (const step of ['send_message', 'send_buttons', 'send_card', 'send_gallery', 'collect_input', 'ai_reply', 'smart_delay', 'actions', 'google_sheets']) expect(steps).toContain(step);
    for (const step of ['send_template', 'send_form', 'payment_link', 'book_appointment', 'ig_comment_reply', 'ask_location']) expect(steps).not.toContain(step);
    expect(triggerTypesForScope('messenger', false).toSorted()).toEqual(['contact_created', 'default_reply', 'first_inbound_message', 'keyword', 'manual', 'outside_hours']);
  });

  it('offers the product card (backlog 304) to an Instagram flow only, and only with its switch', () => {
    expect(nodeTypesForScope('instagram', true)).not.toContain('send_product');
    expect(nodeTypesForScope('instagram', true, true)).toContain('send_product');
    expect(nodeTypesForScope('instagram', true, true)).not.toContain('send_product_list');
    for (const scope of ['messenger', 'any'] as const) expect(nodeTypesForScope(scope, true, true)).not.toContain('send_product');
    expect(nodeTypesForScope('whatsapp', true)).toEqual(nodeTypesForScope('whatsapp', true, true));
  });

  it('draws the Instagram product step with its button text, and the WhatsApp one as before', () => {
    editor('instagram');
    const ig = form('send_product', { product_retailer_id: 'SKU-1', button_text: 'Buy it' });
    expect(ig).toContain('value="Buy it"');
    expect(ig).toContain('open to everyone');
    expect(ig).not.toContain('Footer');
    expect([blurbKey('send_product', 'instagram'), blurbKey('send_product', 'whatsapp')]).toEqual(['nodes.send_product.blurbInstagram', 'nodes.send_product.blurb']);
    editor('whatsapp');
    expect(form('send_product', { product_retailer_id: 'SKU-1' })).not.toContain('open to everyone');
  });

  it('lists its message triggers under Messenger, then contacts', () => {
    const groups = triggerPickerGroups(triggerTypesForScope('messenger', true), 'messenger');
    expect(groups.map((g) => g.group)).toEqual(['messenger', 'contact']);
    expect(groups[0].options.map((o) => o.type)).toEqual(expect.arrayContaining(['keyword', 'first_inbound_message', 'message_received', 'button_reply', 'default_reply']));
  });

  it('offers "Create ticket" only while its switch is on (backlog 179)', () => {
    const types = (tickets?: boolean) => actionPickerGroups(false, true, true, true, false, tickets).flatMap((g) => g.types);
    expect(types()).not.toContain('create_ticket');
    expect(types(true)).toContain('create_ticket');
  });

  it('leaves out the actions publishing refuses, and nothing on the other channels', () => {
    const types = (messenger: boolean) => actionPickerGroups(false, true, true, true, messenger).flatMap((g) => g.types);
    expect(types(true).filter((type) => MESSENGER_REFUSED_ACTIONS.has(type))).toEqual([]);
    expect(types(false)).toEqual(expect.arrayContaining(['log_conversion', 'create_discount_code']));
    expect(types(true).length).toBeLessThan(FLOW_ACTION_TYPES.length);
  });
});

describe('step forms on Messenger', () => {
  it('counts text down from 1,999 characters', () => {
    expect(form('send_message', { text: 'hello' })).toContain('1,994 characters left');
    editor('whatsapp');
    expect(form('send_message', { text: 'hello' })).toContain('4,091 characters left');
  });

  it('shares 640 characters between a button text, its header and its footer, and offers link buttons', () => {
    const html = form('send_buttons', { header_text: 'Hello', text: 'Pick one', footer_text: 'Thanks', buttons: [] });
    expect(html).toContain(`${640 - (5 + 2) - (6 + 2) - 8} characters left`);
    expect(html).toContain(en.Flows.messenger.linkButtonsHelp);
    expect(html).not.toContain('Instagram');
    editor('whatsapp');
    expect(form('send_buttons', { text: '', buttons: [] })).not.toContain(en.Flows.nodes.buttons.addLinkButton);
  });

  it('takes 13 list options with 20-character titles, and leaves out what nobody would see', () => {
    const list = (count: number) => form('send_list', { text: 'Pick', button_label: 'Options', sections: rows(count) });
    expect(list(12)).toContain(en.Flows.builder.form.addRow);
    expect(list(13)).not.toContain(en.Flows.builder.form.addRow);
    expect(list(2)).toContain('maxLength="20"');
    for (const text of [en.Flows.builder.composer.optionDescription, en.Flows.builder.form.addSection, 'value="Options"']) expect(list(2), text).not.toContain(text);
    editor('whatsapp');
    expect(list(10)).not.toContain(en.Flows.builder.form.addRow);
    expect(list(2)).toContain(en.Flows.builder.composer.optionDescription);
  });

  it('offers up to 13 list options and reply buttons in an Instagram flow, and 3 beside a link button', () => {
    const { addRow, addSection, addButton } = en.Flows.builder.form;
    const list = (count: number) => form('send_list', { text: 'Pick', button_label: 'Options', sections: rows(count) });
    const buttons = (count: number, link_buttons?: unknown) => form('send_buttons', { text: 'Pick', buttons: rows(count)[0].rows, link_buttons });
    editor('instagram');
    expect(list(12)).toContain(addRow);
    expect(list(13)).not.toContain(addRow);
    expect(list(13)).not.toContain(addSection);
    expect(list(2)).toContain('up to 13');
    expect(buttons(12)).toContain(addButton);
    expect(buttons(13)).not.toContain(addButton);
    expect(buttons(2, [{ title: 'Web', url: 'https://shop.example' }])).not.toContain(addButton);
    for (const scope of ['whatsapp', 'messenger']) {
      editor(scope);
      expect(buttons(2), scope).toContain(addButton);
      expect(buttons(3), scope).not.toContain(addButton);
    }
  });

  it('takes the files Messenger shows and offers no audio', () => {
    const html = form('send_media', { media_type: 'image' });
    expect(html).toContain('Image (PNG, JPEG, GIF)');
    expect(html).toContain('Video (MP4)');
    expect(html).not.toContain('WebP');
    expect(html).toContain('accept="image/png,image/jpeg,image/gif"');
    expect(html).not.toContain(en.Flows.builder.form.audioLabel);
  });

  it('warns about a wait over 24 hours with Messenger\'s own words', () => {
    const wait = (amount: number) => form('smart_delay', { mode: 'duration', amount, unit: 'days' });
    expect(wait(2)).toContain(en.Flows.nodes.smartDelay.messengerWarning);
    expect(wait(2)).not.toContain(en.Flows.nodes.smartDelay.whatsappWarning);
    expect(form('smart_delay', { mode: 'duration', amount: 2, unit: 'hours' })).not.toContain(en.Flows.nodes.smartDelay.messengerWarning);
  });

  it('offers actions after a valid answer, and says there is no calendar', () => {
    const html = form('collect_input', { prompt_text: 'When?', var_key: 'day', validation: 'date', date_calendar: true, date_quick: ['today'] });
    expect(html).toContain(en.Flows.nodes.actions.onSuccess);
    expect(html).toContain(en.Flows.messenger.calendarHelp);
    expect(html).not.toContain(en.Flows.builder.form.dateAnswer.typingFallback);
  });

  it('offers no buy button on a card, also with payments set up', () => {
    const card = { card: { title: 'Shoes', buttons: [{ type: 'web_url', title: 'Look', url: 'https://example.com' }] } };
    expect(form('send_card', card)).not.toContain(en.Flows.buyButton.label);
    editor('instagram');
    expect(form('send_card', card)).toContain(en.Flows.buyButton.label);
  });

  it('names Messenger beside the Failed path', () => {
    expect(form('send_message', { text: 'x' })).toContain(en.Flows.messenger.failurePathHint);
    expect(render(<KeywordTriggerFields config={{}} onChange={() => {}} t={((key: string) => key) as never} messenger />)).toContain('matchTypeLabel');
  });
});

describe('the phone', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof PhoneBubble>[0]['t'];
  const bubble = (message: object, channel: 'messenger' | 'instagram' = 'messenger', props = {}): ReactElement =>
    <PhoneBubble message={{ id: 1, from: 'bot', ...message } as never} channel={channel} active t={t} {...props} />;

  it('is Messenger\'s for a Messenger flow only', () => {
    expect(['whatsapp', 'any', 'webchat', 'instagram', 'messenger'].map(phoneChannelOf)).toEqual(['whatsapp', 'whatsapp', 'whatsapp', 'instagram', 'messenger']);
    expect(phoneSubtitleKey('messenger')).toBe('phoneSubtitleMessenger');
    expect(render(<PhoneFrame channel="messenger" title="Shop" subtitle="Messenger">x</PhoneFrame>)).toContain('data-phone="messenger"');
  });

  it('colours what the customer says as the app does, also on Instagram', () => {
    const said = { from: 'customer', text: 'Hi' };
    expect(render(bubble(said))).toContain('bg-[#0866ff] text-white');
    expect(render(bubble(said, 'instagram'))).toContain('from-violet-600 to-fuchsia-500 text-white');
  });

  it('draws the buttons step as real buttons in the card, and a list as quick replies', () => {
    const buttons = { text: 'Book?', buttons: ['Yes', 'No'] };
    expect(render(bubble(buttons))).not.toContain('role="group"');
    expect(render(bubble(buttons))).toContain('>Yes</button>');
    expect(render(bubble(buttons, 'instagram'))).toContain('role="group"');
    const list = render(bubble({ text: 'Pick', list: { button: 'Options', rows: [{ id: 'a', title: 'Red' }, { id: 'b', title: 'Blue' }] } }));
    expect(list).toContain('role="group"');
    expect(list).toContain('>Red</button>');
    expect(list).not.toContain('Options');
  });
});

describe('the text about the automated assistant', () => {
  const state = (nodes: BuilderNode[], entry: string | null) => ({ nodes, entry_node_id: entry }) as unknown as BuilderState;
  const ask: BuilderNode = { node_key: 'ask', node_type: 'send_message', config: { text: 'Hi', next_node_key: '' }, position_x: 100, position_y: 300 };

  it('goes in front of the first step', () => {
    const next = withFirstMessage(state([ask], 'ask'), 'I am a bot');
    expect(next.entry_node_id).toBe('automated_assistant');
    expect(next.nodes[0]).toMatchObject({ node_type: 'send_message', config: { text: 'I am a bot', next_node_key: 'ask' }, position_x: 100, position_y: 60 });
    expect(withFirstMessage(next, 'again').entry_node_id).toBe('automated_assistant_2');
  });

  it('goes behind a start step, and works on an empty flow', () => {
    const next = withFirstMessage(state([{ node_key: 'start', node_type: 'start', config: { next_node_key: 'ask' } }, ask], 'start'), 'I am a bot');
    expect(next.entry_node_id).toBe('start');
    expect(next.nodes.find((n) => n.node_key === 'start')?.config.next_node_key).toBe('automated_assistant');
    expect(next.nodes.at(-1)?.config.next_node_key).toBe('ask');
    expect(withFirstMessage(state([], null), 'x').nodes).toHaveLength(1);
  });
});
