// A06 (127): marks through edits and saves, the note in the editor, and that every step and trigger of a loaded draft opens. The texts are the real English ones.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown> }));
vi.mock('./flow-editor-state', async (importOriginal) => ({ ...(await importOriginal<object>()), useFlowEditor: () => h.editor, useOptionalFlowEditor: () => h.editor }));

import { buildFlowFile, readFlowFile, type LoadedFlow } from '@/lib/flows/flow-file';
import { nameOf, STEPS, TRIGGERS } from '@/lib/flows/flow-file-fixtures';
import { openToFill, toFillOf } from '@/lib/flows/to-fill';
import type { FlowNodeType, FlowTriggerType } from '@/lib/flows/types';
import en from '../../../messages/en.json';
import type { BuilderState } from './flow-editor-state';
import { NodeConfigForm } from './forms/node-config-form';
import { ToFillBar, ToFillNote } from './to-fill-note';
import { adoptMarks, EMPTY_MEANS, entryNumber, fillItems, goLiveOrder, keepMarks, leaveAsIs, numberChosen, type FillPlace } from './to-fill-ui';
import { TriggerForm } from './triggers/trigger-form';
import { createHistory, historyReducer, recordEdit } from './use-history';

const real = (children: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={(error) => { throw error; }}>{children}</NextIntlClientProvider>);
const state = (over: object = {}) => ({ name: 'F', description: '', status: 'draft', trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, extra_triggers: [], entry_node_id: 'it',
  fallback_policy: {}, test_numbers: [], test_usernames: [], canvas_notes: [], nodes: [], ...over }) as unknown as BuilderState;
const tagStep = (config: object) => ({ node_key: 'it', node_type: 'set_tag', config, position_x: 0, position_y: 0 });
const open = { mode: 'add', tag_id: '', to_fill: { tag_id: true } };

beforeEach(() => {
  for (const name of ['FLOW_EXTRA_STEPS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SMS_ENABLED', 'SEND_FALLBACK_ENABLED', 'GOOGLE_SHEETS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'PAYMENT_EVENT_TRIGGERS_ENABLED', 'INSTAGRAM_ENABLED', 'IG_SHARE_TRIGGER_ENABLED', 'INSTAGRAM_SHARE_TO_STORY_ENABLED']) vi.stubEnv(name, 'true');
  for (const [name, value] of Object.entries({ APP_URL: 'https://app.example.test', CHAT_LINK_BASE_URL: 'https://go.example', S3_ENDPOINT: 'https://store.example', INSTAGRAM_APP_ID: '1', INSTAGRAM_APP_SECRET: 'x', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'x', GOOGLE_SHEETS_CLIENT_ID: 'x', GOOGLE_SHEETS_CLIENT_SECRET: 'x' })) vi.stubEnv(name, value);
});

describe('marks in the editor', () => {
  it('stay when a form drops them, and go with a value, another type or another step', () => {
    const before = state({ nodes: [tagStep(open)] });
    const edit = (node: object) => keepMarks(before, state({ nodes: [node] })).nodes[0].config;
    expect(openToFill(edit(tagStep({ mode: 'remove', tag_id: '' })))).toEqual(['tag_id']);
    expect(openToFill(edit(tagStep({ mode: 'add', tag_id: 'x' })))).toEqual([]);
    expect(openToFill(edit({ ...tagStep({ text: '' }), node_type: 'send_message' }))).toEqual([]);
    expect(openToFill(edit({ ...tagStep({ tag_id: '' }), node_key: 'new' }))).toEqual([]);
    expect(keepMarks(before, before)).toBe(before);
  });

  it('stay in triggers and settings too', () => {
    const before = state({ trigger_type: 'tag_added', trigger_config: { tag_id: '', to_fill: { tag_id: true } },
      extra_triggers: [{ trigger_type: 'form_submitted', config: { to_fill: { form_id: true } } }], fallback_policy: { to_fill: { number: true } } });
    const after = keepMarks(before, state({ trigger_type: 'tag_added', trigger_config: { tag_id: '' }, extra_triggers: [{ trigger_type: 'form_submitted', config: {} }], fallback_policy: { max_reprompts: 2 } }));
    expect([after.trigger_config, after.extra_triggers![0].config, after.fallback_policy].map(openToFill)).toEqual([['tag_id'], ['form_id'], ['number']]);
  });

  it('come back from the server only in what was not edited since', () => {
    const sent = state({ nodes: [tagStep({ mode: 'add', tag_id: '' }), { ...tagStep({ mode: 'add', tag_id: '' }), node_key: 'two' }] });
    const answer = { flow: {}, nodes: [{ node_key: 'it', config: open }, { node_key: 'two', config: open }] };
    const now = { ...sent, nodes: [sent.nodes[0], { ...sent.nodes[1], config: { mode: 'add', tag_id: 'x' } }] };
    expect(adoptMarks(now, sent, answer).nodes.map((n) => openToFill(n.config))).toEqual([['tag_id'], []]);
    expect(adoptMarks(sent, sent, { flow: {}, nodes: sent.nodes })).toBe(sent);
  });

  it("lose the number's when it was chosen, as an edit to save, so that the draft gets the hash the server has now; no undo brings it back", () => {
    const loaded = state({ fallback_policy: { to_fill: { number: true, entry_limit: true } } });
    const edited = recordEdit(createHistory(loaded), { ...loaded, name: 'G' }, null, 0);
    const after = historyReducer(edited, { type: 'replace', update: numberChosen, unsaved: true });
    expect([after.present, ...after.past].map((s) => openToFill(s.fallback_policy))).toEqual([['entry_limit'], ['entry_limit']]);
    expect([after.seq, after.past.length]).toEqual([edited.seq + 1, 1]);
    // Without the mark nothing is to be saved.
    expect(historyReducer(after, { type: 'replace', update: numberChosen, unsaved: true }).seq).toBe(after.seq);
    expect(historyReducer(edited, { type: 'replace', update: numberChosen }).seq).toBe(edited.seq);
  });

  it('are confirmed, not deleted, by "Leave it as it is"', () => {
    const s = state({ nodes: [tagStep(open)], trigger_type: 'ad_click', trigger_config: { to_fill: { ad_ids: true } }, extra_triggers: [{ trigger_type: 'form_submitted', config: { to_fill: { form_id: true } } }], fallback_policy: { to_fill: { entry_limit: true } } });
    const of = (place: FillPlace, path: string, pick: (s: BuilderState) => unknown) => toFillOf(pick(leaveAsIs(s, place, path)));
    expect(of({ step: 'it' }, 'tag_id', (n) => n.nodes[0].config)).toEqual({ tag_id: false });
    expect(of({ trigger: 0 }, 'ad_ids', (n) => n.trigger_config)).toEqual({ ad_ids: false });
    expect(of({ trigger: 1 }, 'form_id', (n) => n.extra_triggers![0].config)).toEqual({ form_id: false });
    expect(of('settings', 'entry_limit', (n) => n.fallback_policy)).toEqual({ entry_limit: false });
  });
});

/** Everything the file names is missing in this workspace: the emptiest draft there is. */
const loaded = (over: object): LoadedFlow => {
  const source = { name: 'W', description: null, channel_scope: 'whatsapp', trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, extra_triggers: [], entry_node_id: 'it', fallback_policy: {}, canvas_notes: [], whatsapp_config_id: null,
    nodes: [{ node_key: 'it', node_type: 'start', config: { next_node_key: 'other' }, position_x: 0, position_y: 0 }, { node_key: 'other', node_type: 'end', config: {}, position_x: 0, position_y: 0 }], ...over };
  return JSON.parse(JSON.stringify(readFlowFile(JSON.parse(JSON.stringify(buildFlowFile([source as never], nameOf))), () => ({ reason: 'no_match' }))[0]));
};
const editorFor = (s: BuilderState, channelScope = 'whatsapp') => ({ flow: { id: 'f', name: 'F', status: 'draft' }, state: s, setState: vi.fn(), issues: [], reveal: null, channelScope, nodeTypes: [], triggerTypes: [], revealNextIssue: vi.fn(), updateNodeConfig: vi.fn(), addNode: vi.fn() });

describe('a loaded draft', () => {
  it.each(Object.keys(STEPS) as FlowNodeType[])('opens the step %s and names each thing to fill in', (type) => {
    const flow = loaded({ nodes: [{ node_key: 'it', node_type: type, config: STEPS[type], position_x: 0, position_y: 0 }, { node_key: 'other', node_type: 'end', config: {}, position_x: 0, position_y: 0 }] });
    const s = state({ nodes: flow.nodes });
    h.editor = editorFor(s, type.startsWith('ig_') ? 'instagram' : 'whatsapp');
    real(<NodeConfigForm node={s.nodes[0]} allNodes={s.nodes} showAdvanced onUpdateConfig={vi.fn()} />);
    const html = real(<ToFillNote place={{ step: 'it' }} />);
    const paths = openToFill(s.nodes[0].config);
    expect(fillItems(s, { step: 'it' }).map((item) => item.path)).toEqual(paths);
    for (const path of paths) expect(html).toContain(`data-to-fill="${path}"`);
    if (!paths.length) expect(html).toBe('');
  });

  it.each(Object.keys(TRIGGERS) as FlowTriggerType[])('opens the trigger %s and names each thing to fill in', (type) => {
    const flow = loaded({ trigger_type: type, trigger_config: { ...TRIGGERS[type], instagram_account_id: 'a', agent_id: 'm', ad_ids: ['1'], media_ids: ['2'], story_ids: ['3'] } });
    const s = state({ trigger_type: type, trigger_config: flow.triggers[0].config });
    h.editor = editorFor(s);
    real(<TriggerForm type={type} config={s.trigger_config as Record<string, unknown>} onChange={vi.fn()} instagramOnly={type.startsWith('ig_')} shareToStoryOn />);
    const html = real(<ToFillNote place={{ trigger: 0 }} />);
    for (const path of openToFill(s.trigger_config)) expect(html).toContain(`data-to-fill="${path}"`);
  });

  it('says what an empty field means, and offers no way round one the step cannot go without', () => {
    h.editor = editorFor(state({ trigger_type: 'ad_click', trigger_config: { to_fill: { ad_ids: true } } }));
    expect(real(<ToFillNote place={{ trigger: 0 }} />)).toMatch(/Left empty: every ad starts the flow\..*aria-label="Leave it as it is: Ad"/);
    h.editor = { ...editorFor(state({ nodes: [tagStep(open)] })), issues: [{ severity: 'error', scope: 'node', node_key: 'it', field: 'tag_id', code: 'tag', message: '' }] };
    const html = real(<ToFillNote place={{ step: 'it' }} />);
    expect(html).toContain('The flow needs this before it can go live.');
    expect(html).toContain('Fill it in below.');
    expect(html).not.toContain('<button');
  });

  it('Set live names a field once, and errors before what may stay as it is', () => {
    const issue = (field: string, code?: 'toFill') => ({ severity: 'error' as const, scope: 'node' as const, node_key: 'it', field, message: field, code });
    expect(goLiveOrder([issue('tag_id', 'toFill'), issue('assign_to', 'toFill'), issue('tag_id')])).toEqual([issue('tag_id'), issue('assign_to', 'toFill')]);
  });

  it('counts a number only where flows have one, and the bar counts every open thing', () => {
    const s = state({ fallback_policy: { to_fill: { number: true } } });
    expect(fillItems(s, 'settings')).toEqual([{ path: 'number', kind: 'number', entry: null, empty: 'everyNumber' }]);
    expect(fillItems(s, 'settings', false)).toEqual([]);
    for (const [scope, asks] of [['whatsapp', true], ['instagram', false], ['webchat', false], ['messenger', false]] as const) {
      h.editor = editorFor(s, scope);
      expect(real(<ToFillNote place="settings" />) !== '', scope).toBe(asks);
    }
    const toFill = { severity: 'error', scope: 'flow', field: 'number', code: 'toFill', message: '' };
    h.editor = { ...editorFor(s), issues: [toFill, toFill, { ...toFill, code: 'x' }] };
    expect(real(<ToFillBar />)).toContain('2 things still to fill in from the file');
    h.editor = editorFor(s);
    expect(real(<ToFillBar />)).toBe('');
  });

  it('has a text for every meaning of empty, and counts list entries from 1', () => {
    for (const key of [...Object.values(EMPTY_MEANS), 'kept', 'other'] as const) expect(en.Flows.file.fill.empty).toHaveProperty(key);
    expect([entryNumber('headers.1.value'), entryNumber('0.x'), entryNumber('tag_id')]).toEqual([2, 1, null]);
  });
});
