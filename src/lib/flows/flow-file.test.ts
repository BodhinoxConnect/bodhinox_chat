// A06 (127): what is in a flow file and what is taken from one, for every step and trigger type. The routes and the database are in
// flow-file.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultConfigFor } from '@/components/flows/flow-editor-state';
import { buildFlowFile, checkJson, FlowFileError, flowFileText, isFileStep, isFileTrigger, readFlowFile, type FileFlowSource, type LoadedFlow } from './flow-file';
import { FILE_ACTION_TYPES, FLOW_FILE_LIMITS, REF_KINDS, STEP_FIELDS, TRIGGER_FIELDS } from './flow-file-refs';
import { IMPLEMENTED_NODE_TYPES } from './node-registry';
import { find, id, inB, MEMBER, nameOf, SECRET, STEPS, TRIGGERS } from './flow-file-fixtures';
import { flowTemplateChannels, listFlowTemplates } from './templates';
import { openToFill, withToFill } from './to-fill';
import { FLOW_ACTION_TYPES, FLOW_TRIGGER_TYPES, type NodeTiming } from './types';
import { validateFlowForActivation } from './validate';

const flow = (over: Partial<FileFlowSource> = {}): FileFlowSource => ({ name: 'Welcome', description: 'D', channel_scope: 'whatsapp', trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, extra_triggers: [], entry_node_id: 'start',
  fallback_policy: {}, canvas_notes: [], whatsapp_config_id: null, nodes: [node('start', 'start', { next_node_key: 'other' }), node('other', 'end', {})], ...over });
const node = (node_key: string, node_type: string, config: unknown) => ({ node_key, node_type, config, position_x: 10, position_y: -20 });
const step = (type: string, config: unknown) => flow({ nodes: [node('it', type, config), node('other', 'end', {})] });
const save = (source: FileFlowSource) => JSON.parse(JSON.stringify(buildFlowFile([source], nameOf)));
const load = (file: unknown): LoadedFlow => { checkJson(file); return JSON.parse(JSON.stringify(readFlowFile(file, find)[0])); };
const through = (type: string, config: unknown) => { const file = save(step(type, config)); return { text: JSON.stringify(file), saved: file.flows[0].steps[0].settings, ...load(file), config: load(file).nodes[0]?.config }; };
const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const codeOf = (run: () => unknown) => { try { run(); } catch (e) { if (e instanceof FlowFileError) return e.code; throw e; } return 'fine'; };

beforeEach(() => {
  for (const name of ['FLOW_EXTRA_STEPS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SMS_ENABLED', 'SEND_FALLBACK_ENABLED', 'GOOGLE_SHEETS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'PAYMENT_EVENT_TRIGGERS_ENABLED', 'INSTAGRAM_ENABLED', 'IG_SHARE_TRIGGER_ENABLED', 'INSTAGRAM_SHARE_TO_STORY_ENABLED'])
    vi.stubEnv(name, 'true');
  for (const [name, value] of Object.entries({ APP_URL: 'https://app.example.test', CHAT_LINK_BASE_URL: 'https://go.example', S3_ENDPOINT: 'https://store.example', INSTAGRAM_APP_ID: '1', INSTAGRAM_APP_SECRET: 'x', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'x', GOOGLE_SHEETS_CLIENT_ID: 'x', GOOGLE_SHEETS_CLIENT_SECRET: 'x' }))
    vi.stubEnv(name, value);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('[SEC-01] the list of fields', () => {
  it('knows every step, trigger and action type there is', () => {
    expect(Object.keys(STEP_FIELDS).sort()).toEqual([...IMPLEMENTED_NODE_TYPES].sort());
    expect(Object.keys(TRIGGER_FIELDS).sort()).toEqual([...FLOW_TRIGGER_TYPES].sort());
    expect([...FILE_ACTION_TYPES].sort()).toEqual([...FLOW_ACTION_TYPES].sort());
    expect(IMPLEMENTED_NODE_TYPES.every(isFileStep) && FLOW_TRIGGER_TYPES.every(isFileTrigger)).toBe(true);
  });

  it.each(IMPLEMENTED_NODE_TYPES)('%s: comes back whole in another workspace, with names in the file and no id', (type) => {
    const timing: Required<NodeTiming> = { delay_seconds: 5, timeout_minutes: 10, after_timeout: 'other' };
    const { text, config, missing } = through(type, { ...STEPS[type], ...timing });
    expect(config).toEqual(clean({ ...inB(STEPS[type]), ...timing }));
    expect(missing).toEqual([]);
    for (const kind of REF_KINDS) if (kind !== 'template' && kind !== 'workspace_field') expect(text).not.toContain(id(kind));
  });

  it.each(FLOW_TRIGGER_TYPES)('trigger %s: the same', (type) => {
    const file = save(flow({ trigger_type: type, trigger_config: TRIGGERS[type] }));
    expect(load(file)).toMatchObject({ triggers: [{ trigger_type: type, config: clean(inB(TRIGGERS[type])) }], missing: [] });
    expect(JSON.stringify(file)).not.toMatch(/[ab]{8}-0000/);
  });

  it.each(IMPLEMENTED_NODE_TYPES)('%s: the editor stores no field that the list does not know', (type) => {
    const config = defaultConfigFor(type);
    expect(Object.keys(config).filter((key) => !Object.hasOwn(STEP_FIELDS[type], key))).toEqual([]);
  });

  it('keeps every ready-made flow as it is', () => {
    for (const t of listFlowTemplates()) {
      const source = flow({ name: t.name, trigger_type: t.trigger_type, trigger_config: t.trigger_config, entry_node_id: t.entry_node_id, channel_scope: flowTemplateChannels(t)[0], nodes: t.nodes.map((n) => node(n.node_key, n.node_type, n.config)) });
      const out = load(buildFlowFile([source], (_, value) => value));
      const refs = out.missing.filter((m) => m.reason === 'left_out' && m.kind !== 'post');
      expect(refs, t.name).toEqual([]);
      expect(out.nodes.map((n) => n.node_key), t.name).toEqual(source.nodes.map((n) => n.node_key));
      expect(out.nodes.map((n) => Object.keys(withToFill(n.config, {})).sort()), t.name).toEqual(source.nodes.map((n) => Object.keys(clean(n.config) as object).sort()));
    }
  });

  it('keeps the channel of a flow, Messenger too; one of both channels from before becomes a WhatsApp one', () => {
    for (const [scope, channel] of [['whatsapp', 'whatsapp'], ['instagram', 'instagram'], ['webchat', 'webchat'], ['messenger', 'messenger'], ['any', 'whatsapp']]) {
      const file = save(flow({ channel_scope: scope }));
      expect(file.flows[0].channel, scope).toBe(channel);
      expect(load(file).channel, scope).toBe(channel);
    }
  });

  it('keeps the values of an SMS whose template names its variables in an Indian language', () => {
    const values = { 'नाम': { type: 'static', value: '{{contact.name}}' }, 'ക്ഷ\u200dേമം_1': { type: 'static', value: 'x' }, 'பெயர் 2': { type: 'stop_link' } };
    expect(through('send_sms', { sms_template_id: id('sms_template'), values })).toMatchObject({ config: { values }, missing: [] });
    const backup = { fallback_rule: { steps: [{ channel: 'sms', template_id: id('sms_template'), values }] } };
    expect(through('send_template', { template_name: id('template'), ...backup }).config).toMatchObject({ fallback_rule: { steps: [{ values }] } });
  });
});

describe('[SEC-02] what is never in a file', () => {
  it('puts no id into it, whatever field somebody stored it in', () => {
    const poison = (value: unknown): unknown => (typeof value === 'string' ? `${value} ${SECRET}` : Array.isArray(value) ? value.map(poison)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ['type', 'target', 'subject'].includes(k) ? v : poison(v)])) : value);
    for (const type of IMPLEMENTED_NODE_TYPES) {
      const text = JSON.stringify(save(step(type, { ...(poison(STEPS[type]) as object), unknown_field: 'secret-in-an-unknown-field', agent_id: MEMBER, assign_to: MEMBER, spreadsheet_id: 'sheet-secret-1' })));
      expect(text, type).not.toMatch(/9f8e7d6c|7a7a7a7a|unknown-field|sheet-secret|[ab]{8}-0000/);
    }
    for (const type of FLOW_TRIGGER_TYPES) {
      const text = JSON.stringify(save(flow({ trigger_type: type, trigger_config: { ...(poison(TRIGGERS[type]) as object), instagram_account_id: MEMBER, agent_id: MEMBER, ad_ids: ['120200001'], media_ids: ['17900000000000001'], story_ids: ['17900000000000002'],
        next_after: '2026-12-01T00:00:00Z', resolved_media_id: '17900000000000003', caption_code: 'bxab12', x: 'secret-in-an-unknown-field' } })));
      expect(text, type).not.toMatch(/9f8e7d6c|7a7a7a7a|unknown-field|1202000|1790000|bxab12|2026-12-01/);
    }
  });

  it('names no member, number, account, post, ad or sheet, and says so when it is loaded', () => {
    const left = (type: string, config: object) => through(type, config).missing.map((m) => [m.field, m.kind, m.reason]);
    expect(left('assign_agent', { mode: 'specific', agent_id: MEMBER })).toEqual([['agent_id', 'member', 'left_out']]);
    expect(left('handoff', { note: 'N', assign_to: MEMBER })).toEqual([['assign_to', 'member', 'left_out']]);
    expect(left('google_sheets', { op: 'insert_row', spreadsheet_id: '1AbC' })).toEqual([['spreadsheet_id', 'spreadsheet', 'left_out']]);
    const source = flow({ channel_scope: 'instagram', whatsapp_config_id: MEMBER, trigger_type: 'ig_comment', trigger_config: { post_scope: 'specific', media_ids: ['179'], instagram_account_id: MEMBER } });
    expect(load(save(source)).missing.map((m) => [m.trigger, m.step, m.field, m.kind])).toEqual([['ig_comment', null, 'instagram_account_id', 'account'], ['ig_comment', null, 'media_ids', 'post'], [null, null, 'number', 'number']]);
    expect(through('condition', { subject: 'system', subject_key: 'ig_username', operator: 'equals', value: 'one.customer' })).toMatchObject({ text: expect.not.stringContaining('one.customer'), config: { value: '' }, missing: [{ field: 'value', kind: 'customer' }] });
  });

  it('keeps only method, host, path and names of an API step', () => {
    const { text, config, missing } = through('api_request', { method: 'POST', url: 'https://user:pa55@api.example:8443/v1/orders?api_key=q-secret#h-secret', params: [{ key: 'token', value: 'p-secret' }],
      headers: [{ key: 'Authorization: Bearer', value: 'h-secret' }], body: '{"key":"b-secret"}', fallback_next: 'other' });
    expect(text).not.toMatch(/secret|pa55|user/);
    expect(config).toMatchObject({ method: 'POST', url: 'https://api.example:8443/v1/orders', params: [{ key: 'token', value: '' }], headers: [{ key: 'Authorization', value: '' }], body: '' });
    expect(missing.map((m) => [m.field, m.kind])).toEqual([['url', 'value'], ['params.0.value', 'value'], ['headers.0.value', 'value'], ['body', 'value']]);
  });

  it.each([
    ['https://hooks.example/services/T0ABCDEF1/B0ABCDEF2/abcDEFghiJKLmnoPQRstu', 'https://hooks.example/services'],
    ['https://bot.example/bot123456:AAsecret/sendMessage', 'https://bot.example'],
    ['https://graph.example/v20.0/109876543210987/messages', 'https://graph.example/v20.0'],
    [`https://api.example/things/${SECRET}/x`, 'https://api.example/things'],
    ['https://api.example/send-order-message-v2/{{vars.id}}', 'https://api.example/send-order-message-v2/{{vars.id}}'],
    // The key of a web hook is its path, also when it is short, in pieces or of letters only.
    ['https://hooks.zapier.com/hooks/catch/1234567/b3xyz12/', 'https://hooks.zapier.com/hooks'], ['https://hooks.zapier.com/x/12345678/abcdefg/', 'https://hooks.zapier.com/x'],
    ['https://n8n.example/webhook/abcdefghij', 'https://n8n.example/webhook'], ['https://n8n.example/webhook/', 'https://n8n.example/webhook/'],
    ['https://api.example/x/a1b2-c3d4-e5f6-g7h8', 'https://api.example/x'], ['https://api.example/x/1234-5678/y', 'https://api.example/x'], ['https://api.example/v20.0/v2/order-list-v3', 'https://api.example/v20.0/v2/order-list-v3'],
    // Only what is replaced when the step runs is a placeholder, with or without spaces.
    [`https://api.example/x/{{custom.${SECRET}}}`, 'https://api.example/x'], ['https://api.example/x/{{k8secretABCdefghij}}', 'https://api.example/x'], ['https://api.example/x/{{ vars.id/items', 'https://api.example/x'], ['https://{{keyinthehost}}.example/x', ''],
    ['https://user:pa/ss@api.example/x', ''], ['ftp://api.example', ''], ['https://app.example.test/api/media/object?bucket=flow-media&key=account-x', ''],
  ])('takes a key out of the path of an API step: %s', (url, kept) => {
    const out = through('api_request', { method: 'GET', url });
    expect(out.config?.url).toBe(kept);
    expect(out.missing.length).toBe(kept === url ? 0 : 1);
  });

  it('keeps a placeholder that is written with spaces', () => {
    const out = through('api_request', { method: 'GET', url: 'https://{{ workspace.my_workspace_field }}/orders/{{ vars.id }}/items' });
    expect(out).toMatchObject({ config: { url: 'https://{{workspace.my_workspace_field}}/orders/{{vars.id}}/items' }, missing: [] });
  });

  it.each([
    ['https://app.example.test/my-booking/tok', 'address'], ['https://APP.example.test./book/shop-of-a', 'address'], ['http://app.example.test', 'address'], ['https://go.example/c/abc', 'address'],
    [`/api/media/object?bucket=flow-media&key=account-${SECRET}%2Fa.png`, 'file'], ['https://app.example.test/api/media/object?key=x', 'file'], ['https://older.example/api/media/object?key=x', 'file'],
    ['https://bucket.store.example/a.png', 'file'], ['http://shop.example/a.png', 'address'], ['https://user:pw@shop.example/a.png', 'address'], ['https://shop.example/a.png?X-Amz-Signature=abc', 'address'], ['javascript:alert(1)', 'address'],
  ])('leaves out the address %s', (media_url, kind) => {
    const out = through('send_media', { media_type: 'image', media_url });
    expect(out.saved.media_url).toEqual({ left_out: kind });
    expect(out).toMatchObject({ config: { media_url: '' }, missing: [{ field: 'media_url', kind, reason: 'left_out' }] });
  });

  it.each(['token=a', 'x?access_token=a', 'api_key=a', 'apiKey=a', 'api%5Fkey=a', 'access_key=a', 'AccessKeyId=a', 'auth_key=a', 'x-auth=a', 'pwd=a', 'user_pwd=a', 'jwt=a', 'code=a', 'auth_code=a', 'private-key=a', 'sig=a', 'a=1&hmac=a', 'sid=a', 'pass=a', 'a=1#key=a', 'a=1;otp=a'])(
    'leaves out an address that carries a key: %s', (query) => expect(through('send_media', { media_type: 'image', media_url: `https://shop.example/a.png?${query}` })).toMatchObject({ config: { media_url: '' }, missing: [{ field: 'media_url', kind: 'address' }] }));
  it.each(['utm_source=ig&utm_campaign=x', 'keyword=a', 'country_code=IN&coupon_code=SAVE', 'monkey=1', 'author=a', 'signup=1', 'design=2', 'token', 'q=code', '=a', '%zz=1', 'passenger=2', 'postcode=560001'])(
    'keeps any other address: %s', (query) => { const media_url = `https://shop.example/a.png?${query}`; expect(through('send_media', { media_type: 'image', media_url })).toMatchObject({ config: { media_url }, missing: [] }); });

  it('takes ids and own addresses out of a text and says which one to check', () => {
    const out = through('send_message', { text: `See https://app.example.test/api/media/object?key=1 and ${SECRET.slice(0, 20)}${SECRET}${SECRET.slice(20)} https://shop.example/x` });
    expect(out.text).not.toMatch(/9f8e7d6c|api\/media/);
    expect(out).toMatchObject({ config: { text: 'See  and  https://shop.example/x' }, missing: [{ field: 'text', kind: 'file' }] });
  });

  it("takes this app's own pages out of a text, with and without https", () => {
    const text = 'Book: https://app.example.test/book/shop-of-a or App.example.test/join/tok, https://go.example/c/abc. Or https://myapp.example.test/x, app.example.test.shop.example, me@app.example.test';
    const out = through('send_message', { text });
    expect(out).toMatchObject({ config: { text: 'Book:  or   Or https://myapp.example.test/x, app.example.test.shop.example, me@app.example.test' }, missing: [{ field: 'text', kind: 'address' }] });
  });

  it("leaves a customer's name, phone and e-mail out of a condition, and keeps what is about many", () => {
    const kept = (subject_key: string, operator: string | undefined, value: string, subject = 'contact_field', value2?: string) => { const out = through('condition', { subject, subject_key, operator, value, value2 }); return out.missing.length ? out.missing.map((m) => `${m.field} ${m.kind}`).join() : out.config?.value; };
    for (const [key, value] of [['phone', '+919876543210'], ['name', 'One Customer'], ['email', 'one@customer.example']]) for (const operator of ['equals', 'not_equals', undefined]) expect(kept(key, operator, value)).toBe('value customer');
    expect([kept('email', 'contains', 'one@customer.example'), kept('phone', 'contains', '98765 43210'), kept('phone', 'between', '9', 'contact_field', '9876543210')]).toEqual(['value customer', 'value customer', 'value2 customer']);
    expect([kept('email', 'contains', '@gmail.com'), kept('phone', 'contains', '+91'), kept('name', 'equals', '{{vars.name}}'), kept('company', 'equals', 'Acme'), kept('x', 'equals', '9876543210', 'var')]).toEqual(['@gmail.com', '+91', '{{vars.name}}', 'Acme', '9876543210']);
  });

  it('the same in a custom field and in the audience of a schedule: a whole phone number or e-mail address, no date, amount or plain word', () => {
    const inRule = (value: string, operator: string) => { const out = through('condition', { rules: [{ subject: 'custom_field', subject_key: id('field'), operator, value }] }); return out.missing.length ? out.missing.map((m) => `${m.field} ${m.kind}`).join() : (out.config?.rules as { value: string }[])[0].value; };
    for (const value of ['+91 98765 43210', '+91-98-7654-3210', 'one@customer.example']) for (const operator of ['equals', 'not_equals', 'contains']) expect(inRule(value, operator), value).toBe('rules.0.value customer');
    for (const value of ['Gold', '560001', '2026-12-27', '27.12.2026', '27-12-2026', '2026-12-27T10:00', '{{contact.phone}}', '@gmail.com']) expect(inRule(value, 'equals')).toBe(value);
    for (const operator of ['gt', 'gte', 'lt', 'lte', 'between']) expect(inRule('10000000', operator)).toBe('10000000');
    const audience = (value: string, operator = 'is') => { const file = save(flow({ trigger_type: 'schedule', trigger_config: { schedule: '0 9 * * *', timezone: 'UTC', audience: { type: 'custom_field', customField: { fieldId: id('field'), operator, value } } } })); return { text: JSON.stringify(file), out: load(file) }; };
    for (const [value, operator] of [['+919876543210', 'is'], ['one@customer.example', 'is_not'], ['98765 43210', 'contains']]) {
      const { text, out } = audience(value, operator);
      expect(text).not.toContain(value);
      expect(out).toMatchObject({ triggers: [{ config: { audience: { customField: { fieldId: id('field', 'b'), value: '' } }, to_fill: { 'audience.customField.value': true } } }], missing: [{ field: 'audience.customField.value', kind: 'customer' }] });
    }
    expect(audience('Gold').out).toMatchObject({ triggers: [{ config: { audience: { customField: { value: 'Gold' } } } }], missing: [] });
  });

  it('refuses a file that would still hold an id, and names the flow', () => {
    const flows = (text: string) => ({ format: 'f', version: 1, flows: [{ a: 'fine' }, { text }] });
    expect(JSON.parse(flowFileText(flows('fine'), ['One', 'Two']))).toEqual(flows('fine'));
    expect(() => flowFileText(flows(SECRET), ['One', 'Two'])).toThrow(expect.objectContaining({ code: 'cannot_be_saved', status: 409, detail: { flow: 'Two' } }));
  });

  it('says that a flow a step starts is not in the file', () => {
    const start = (flow_id: string) => [node('it', 'connect_flow', { flow_id })];
    const other = id('flow'), inside = id('flow', 'b');
    const file = JSON.parse(JSON.stringify(buildFlowFile([flow({ id: inside, nodes: start(other) }), flow({ id: MEMBER, nodes: start(inside) })], () => 'Same name')));
    expect(file.flows.map((f: { steps: { settings: object }[] }) => f.steps[0].settings)).toEqual([{ flow_id: { ref: 'flow', name: 'Same name', outside: true } }, { flow_id: { ref: 'flow', name: 'Same name' } }]);
    const asked: unknown[] = [];
    readFlowFile(file, (_, name, __, outside) => { asked.push([name, outside]); return { reason: 'no_match' }; });
    expect(asked).toEqual([['Same name', true], ['Same name', false]]);
  });

  it('gives a step or button whose key is an id a new one, the same everywhere', () => {
    const file = save(flow({ entry_node_id: SECRET, nodes: [node(SECRET, 'send_buttons', { text: 'T', buttons: [{ reply_id: MEMBER, title: 'A', next_node_key: 'step_1' }] }), node('step_1', 'actions', { actions: [{ type: 'add_to_email_list', consent_reply_id: MEMBER }], next_node_key: SECRET })] }));
    const out = load(file);
    expect(out.entry).toBe('step_2');
    expect(out.nodes[1].config).toEqual({ actions: [{ type: 'add_to_email_list', consent_reply_id: 'id_1' }], next_node_key: 'step_2' });
    expect(out.nodes[0].config).toMatchObject({ buttons: [{ reply_id: 'id_1', next_node_key: 'step_1' }] });
  });

  it('takes control characters out', () => {
    expect(load(save(step('send_message', { text: 'a\u0000b\ud800c\nd' }))).nodes[0].config).toEqual({ text: 'abc\nd' });
  });
});

describe('[SEC-03] what is not taken from a file', () => {
  const file = (settings: object, type = 'send_message') => ({ format: 'bodhinox-flows', version: 1, flows: [{ name: 'F', channel: 'whatsapp', triggers: [{ type: 'manual', settings: {} }], entry: 'a', steps: [{ key: 'a', type, x: 1, y: 2, settings }], settings: {}, notes: [] }] });
  /** The config without its marks, which are exactly the fields in `missing`. */
  const taken = (settings: object, type: string) => { const out = load(file(settings, type)); expect(openToFill(out.nodes[0].config)).toEqual([...new Set(out.missing.map((m) => m.field))]); return { config: withToFill(out.nodes[0].config, {}), missing: out.missing.map((m) => `${m.field} ${m.kind} ${m.reason}`) }; };

  it('ids, values, members, own files and unknown fields typed in by hand', () => {
    expect(taken({ mode: 'add', tag_id: SECRET, evil: 1 }, 'set_tag')).toEqual({ config: { mode: 'add', tag_id: '' }, missing: ['tag_id tag left_out'] });
    expect(taken({ mode: 'add', tag_id: { ref: 'tag', name: 'Nobody' } }, 'set_tag')).toEqual({ config: { mode: 'add', tag_id: '' }, missing: ['tag_id tag no_match'] });
    expect(taken({ mode: 'add', tag_id: { ref: 'flow', name: 'x', id: SECRET } }, 'set_tag').missing).toEqual(['tag_id tag left_out']);
    expect(taken({ mode: 'specific', agent_id: MEMBER }, 'assign_agent')).toEqual({ config: { mode: 'specific' }, missing: ['agent_id member left_out'] });
    expect(taken({ headers: [{ key: 'X', value: 'typed' }], body: 'typed', url: 'https://x.example/?a=typed' }, 'api_request')).toEqual({ config: { url: 'https://x.example/', headers: [{ key: 'X', value: '' }], body: '' }, missing: ['url value left_out', 'headers.0.value value left_out', 'body value left_out'] });
    expect(taken({ text: `{{custom.${SECRET}|you}} ${SECRET}` }, 'send_message')).toEqual({ config: { text: '{{custom.|you}} ' }, missing: ['text id left_out'] });
    expect(taken({ text: '{{custom:Nobody|you}}, {{custom:%E0%A4%A}}' }, 'send_message')).toEqual({ config: { text: 'you, ' }, missing: ['text field no_match', 'text field no_match'] });
    expect(taken({ media_type: 'image', media_url: { left_out: 'file', kept: '/api/media/object?key=x' } }, 'send_media')).toEqual({ config: { media_type: 'image', media_url: '' }, missing: ['media_url file left_out'] });
    expect(taken({ text: ['no text'], next_node_key: 'not there' }, 'send_message')).toEqual({ config: { next_node_key: '' }, missing: [] });
    expect(load({ ...file({}), flows: [{ ...file({}).flows[0], id: SECRET, status: 'active', test_numbers: ['919999999999'], user_id: SECRET }] })).not.toHaveProperty('status');
  });

  it('a workspace field this workspace does not have, in a text or an address', () => {
    const none = (path: string, key: string) => `${path} workspace_field ${key}`;
    const asked = (settings: object, type: string) => { const out = load(file(settings, type)); expect(openToFill(out.nodes[0].config)).toEqual([...new Set(out.missing.map((m) => m.field))]); return { config: withToFill(out.nodes[0].config, {}), missing: out.missing.map((m) => `${m.field} ${m.kind} ${m.name}`) }; };
    const text = 'Call {{workspace.phone}} or {{ workspace.phone }}, {{workspace.my_workspace_field}} {{workspace.Hours}}';
    expect(asked({ text }, 'send_message')).toEqual({ config: { text }, missing: [none('text', 'phone'), none('text', 'Hours')] });
    expect(asked({ media_url: '{{workspace.logo}}' }, 'send_media')).toEqual({ config: { media_url: '{{workspace.logo}}' }, missing: [none('media_url', 'logo')] });
    expect(asked({ media_url: '{{vars.logo}}' }, 'send_media')).toEqual({ config: { media_url: '{{vars.logo}}' }, missing: [] });
    expect(asked({ url: 'https://{{workspace.host}}/v1' }, 'api_request')).toEqual({ config: { url: 'https://{{workspace.host}}/v1', body: '' }, missing: [none('url', 'host')] });
    expect(asked({ text: { left_out: 'id', kept: 'Call {{workspace.phone}}' } }, 'send_message')).toEqual({ config: { text: 'Call {{workspace.phone}}' }, missing: ['text id null', none('text', 'phone')] });
  });

  it('an entry of a list that is left away does not move the marks of the ones after it', () => {
    expect(taken({ headers: ['junk', { key: 'X', value: 'typed' }] }, 'api_request')).toEqual({ config: { headers: [{ key: 'X', value: '' }], body: '' }, missing: ['headers.0.value value left_out'] });
    // Nothing is left of a choice in a list, so the list is what to look at.
    expect(taken({ date_quick: ['someday', 'today'] }, 'collect_input')).toEqual({ config: { date_quick: ['today'] }, missing: ['date_quick value left_out'] });
  });

  it('a field of another type where only a date field starts the flow', () => {
    const of = (type: string): Parameters<typeof readFlowFile>[1] => (_, __, parent) => (parent === undefined || parent === type ? { id: SECRET } : { reason: 'no_match' });
    const f = { ...file({}, 'end') }, date = { ...f, flows: [{ ...f.flows[0], triggers: [{ type: 'contact_date', settings: { field_id: { ref: 'field', name: 'Birthday' } } }] }] };
    expect(readFlowFile(date, of('date'))[0]).toMatchObject({ triggers: [{ config: { field_id: SECRET } }], missing: [] });
    expect(readFlowFile(date, of('text'))[0]).toMatchObject({ triggers: [{ config: { field_id: '', to_fill: { field_id: true } } }], missing: [{ field: 'field_id', kind: 'field', reason: 'no_match' }] });
  });

  it('a backup of a kind this version does not know, without losing it in silence', () => {
    expect(taken({ fallback_rule: { steps: [{ channel: 'pigeon', text: 'T' }] } }, 'send_template')).toEqual({ config: { fallback_rule: { steps: [{}] } }, missing: ['fallback_rule.steps.0.channel value left_out'] });
  });

  it('an id that is put together from pieces', () => {
    const [head, tail] = [SECRET.slice(0, 24), SECRET.slice(28)], middle = SECRET.slice(24, 28);
    for (const piece of [`{{custom:nope|${middle}}}`, `{{custom:no{{custom:nope}}pe|${middle}}}`, `{{cus${MEMBER}tom:nope|${middle}}}`, `{{custom:{{custom:nope|n}}ope|${middle}}}`, `{{cus${MEMBER}tom:no${MEMBER}pe|${middle}}}`])
      for (const text of [`a {{custom.${head}${piece}${tail}}} b`, `${head}${piece}${tail}`]) expect(JSON.stringify(taken({ text }, 'send_message').config), text).not.toMatch(/9f8e7d6c-?1111-?4222-?8333-?444455556666|\{\{custom\.[0-9a-f]/);
    // Beside a field that is found, only that one's id is in the text.
    const found = `{{custom:${encodeURIComponent(nameOf('field', id('field'))!)}|x}}`;
    expect(taken({ text: `{{custom:nope|A}} ${found} ${SECRET} ${found}` }, 'send_message').config).toEqual({ text: `A {{custom.${id('field', 'b')}|x}}  {{custom.${id('field', 'b')}|x}}` });
  });

  it('characters PostgreSQL refuses, also behind a code or at a cut', () => {
    const names: string[] = [];
    readFlowFile(file({ text: '{{custom:a%00b|x}} {{custom:a%ED%A0%80b}}' }), (_, name) => { names.push(name); return { reason: 'no_match' }; });
    expect(names.join()).not.toMatch(/a/);
    const smile = '\u{1f600}', at = (n: number) => `${'x'.repeat(n - 1)}${smile}`, half = /[\ud800-\udbff](?![\udc00-\udfff])/;
    const f = file({ text: `{{custom:${encodeURIComponent(at(200))}}}` });
    const out = load({ ...f, flows: [{ ...f.flows[0], name: at(200), description: at(2000), notes: [{ text: at(1000), x: 0, y: 0 }] }] });
    expect([out.name.length, out.description?.length, out.notes[0].text.length, out.missing[0].name?.length]).toEqual([199, 1999, 999, 199]);
    for (const text of [out.name, out.description!, out.notes[0].text, out.missing[0].name!]) expect(text).not.toMatch(half);
  });

  it('further triggers that are too big for the editor to save', () => {
    const f = file({}, 'end'), more = (n: number) => ({ ...f, flows: [{ ...f.flows[0], triggers: [{ type: 'ig_ref', settings: {} }, { type: 'ig_ref', settings: { refs: ['x'.repeat(n)] } }] }] });
    expect(load(more(65_000)).triggers).toHaveLength(2);
    expect(codeOf(() => load(more(66_000)))).toBe('invalid_file');
  });

  it('a file that is not ours, too big, or has a step, trigger or setting that is unknown or switched off', () => {
    const f = file({ text: 'T' }), one = f.flows[0];
    const flows = (...list: unknown[]) => ({ ...f, flows: list });
    const run = (value: unknown) => codeOf(() => load(value));
    expect(run(f)).toBe('fine');
    for (const other of [null, [], 'x', {}, { format: 'other' }]) expect(run(other)).toBe('wrong_format');
    expect(run({ ...f, version: 0 })).toBe('unsupported_version');
    expect(run(flows())).toBe('invalid_file');
    expect(run(flows(...Array(50).fill(one)))).toBe('fine');
    expect(run(flows(...Array(51).fill(one)))).toBe('too_many_flows');
    const steps = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, type: 'end', settings: {} }));
    expect(run(flows({ ...one, steps: steps(200) }))).toBe('fine');
    expect(run(flows({ ...one, steps: steps(201) }))).toBe('too_many_steps');
    for (const bad of [{ name: ' ' }, { channel: 'any' }, { triggers: [] }, { triggers: Array(6).fill(one.triggers[0]) }, { steps: [one.steps[0], one.steps[0]] }, { steps: [{ ...one.steps[0], key: SECRET }] }, { steps: 'x' }]) expect(run(flows({ ...one, ...bad })), JSON.stringify(bad)).toBe('invalid_file');
    for (const type of ['send_contact', 'nope', 'constructor', 5]) expect(run(file({}, type as string))).toBe('unknown_step');
    for (const type of ['nope', 'toString']) expect(run(flows({ ...one, triggers: [{ type }] }))).toBe('unknown_trigger');
    expect(run(file({ actions: [{ type: 'delete_contact' }] }, 'actions'))).toBe('invalid_file');
    const rule = file({ template_name: { ref: 'template', name: 'x' }, fallback_rule: { steps: [] } }, 'send_template');
    expect(run(rule)).toBe('fine');
    for (const name of ['FLOW_EXTRA_STEPS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED', 'GOOGLE_SHEETS_ENABLED', 'AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'PAYMENT_EVENT_TRIGGERS_ENABLED', 'IG_SHARE_TRIGGER_ENABLED', 'INSTAGRAM_SHARE_TO_STORY_ENABLED']) vi.stubEnv(name, '');
    for (const type of ['send_location', 'send_sms', 'google_sheets']) expect(run(file({}, type))).toBe('step_not_enabled');
    for (const type of ['schedule', 'button_reply', 'ig_shared_post', 'ig_share_to_story']) expect(run(flows({ ...one, triggers: [{ type }] }))).toBe('trigger_not_enabled');
    expect(run(rule)).toBe('setting_not_enabled');
  });

  describe('stays fast at its full size, whatever it was made of', () => {
    const { bytes, flows, links } = FLOW_FILE_LIMITS, room = bytes - 2000;
    const long = (part: string, n = room) => part.repeat(Math.ceil(n / part.length)).slice(0, n);
    const times = <T,>(value: T, n = Math.floor(room / (JSON.stringify(value).length + 1))) => Array<T>(n).fill(value);
    const steps = (type: string, settings: object) => { const one = file({}).flows[0], list = times({ key: 'a000000', type, settings }, Math.min(200 * flows, links)).slice(0, Math.floor(0.98 * room / (JSON.stringify(settings).length + type.length + 38))).map((step, i) => ({ ...step, key: `a${i}` }));
      return { ...file({}), flows: Array.from({ length: Math.ceil(list.length / 200) }, (_, i) => ({ ...one, steps: list.slice(i * 200, i * 200 + 200) })) }; };
    /** Longest address the check reads, so as many as fit. */
    const address = (start: string, part: string) => start + long(part, 2048 - start.length);
    const ADDRESSES = { 'question marks and names': `https://x.example/${'?'.repeat(1000)}${long('token', 1000)}`, names: address('https://x.example/', '?token'), 'empty names': address('https://x.example/?', '=&'), 'coded names': address('https://x.example/', '?%41='), 'capital letters': address('https://x.example/?', 'aB'),
      dots: address('https://', 'a.'), 'at signs': address('https://', 'a@'), 'almost ids': address('https://x.example/', 'abcdef0-'), parts: address('https://x.example/', '/a'), 'way up': address('https://x.example/', '../'), placeholders: address('https://', '{{vars.a}}'), 'open placeholders': address('https://', '{{vars.'), spaces: `https://x.example/{{${' '.repeat(2000)}a`, media: address('https://x.example/', '/api/media') };
    const TEXTS = { media: long('/api/media'), 'own files': long('/api/a '), 'own pages': long(' app.example.test'), 'own addresses': long(' app.example.test/api/media/object?key=1'), 'https only': 'https://'.repeat(links), 'as many addresses as may be': long('https://%C3%BC.x ', 16 * links) + long(' app.example.test', room - 16 * links),
      'names without a match': long('{{custom:a}} '), 'names in names': long('{{cus{{custom:a}}tom:b}} '), 'long names': long(`{{custom:${'a'.repeat(1990)}`), 'open braces': long('{{'), 'open field ids': long('{{custom.abcdef01'), 'workspace fields': long('{{workspace.a}} '), 'open workspace field': `{{${' '.repeat(room - 2)}`,
      ids: long(`${SECRET} `), 'ids in ids': long(`${SECRET.slice(0, 20)}${SECRET}${SECRET.slice(20)} `), hex: long('abcdef01'), 'hex and dashes': long('12345678-'), 'phone digits': long('1          '), 'e-mail signs': long('a@b.'), spaces: ' '.repeat(room) };
    const FILES: [string, () => object][] = [
      ...Object.entries(ADDRESSES).flatMap(([name, url]): [string, () => object][] => [[`addresses: ${name}`, () => file({ link_buttons: times({ title: 't', url }) }, 'send_buttons')], [`API addresses: ${name}`, () => steps('api_request', { url })]]),
      ...Object.entries(TEXTS).flatMap(([name, text]): [string, () => object][] => [[`one text: ${name}`, () => file({ text })], [`short texts: ${name}`, () => file({ alt_texts: times(text.slice(0, 200)).slice(0, name === 'https only' || name.startsWith('as many') ? links / 25 : undefined) })],
        [`condition: ${name}`, () => file({ subject: 'contact_field', subject_key: 'email', operator: 'contains', value: text }, 'condition')]]),
      ['things to look up', () => file({ actions: times({ type: 'add_tag', tag_id: { ref: 'tag', name: 'n0000' } }) }, 'actions')], ['API steps', () => steps('api_request', { url: 'https://x.example/{{vars.a}}/ab/v1' })],
    ];
    // Loading walks a file twice, the second time inside the transaction. A loaded computer needs up to 0.5 s; the bound only has to catch a pattern that grows with the square.
    it.each(FILES)('%s', (_, make) => {
      const made = JSON.stringify(make());
      expect(Buffer.byteLength(made)).toBeLessThanOrEqual(bytes);
      const parsed = JSON.parse(made), started = performance.now();
      checkJson(parsed);
      for (let i = 0; i < 2; i++) readFlowFile(parsed, () => ({ reason: 'no_match' }));
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it('refuses more values or addresses than that', () => {
      for (const settings of [{ alt_texts: times('') }, { alt_texts: Array(FLOW_FILE_LIMITS.values).fill(1) }, { text: 'https://a '.repeat(links + 1) }, { x: Array(links + 1).fill('https://a') }]) expect(codeOf(() => load(file(settings)))).toBe('file_too_large');
      expect(codeOf(() => flowFileText({ format: 'f', version: 1, flows: [{ text: '://'.repeat(links + 1) }] }, ['One']))).toBe('file_too_large');
    });

    it('and is still cleaned', () => {
      expect(load(file({ text: 'abcdef01'.repeat(100_000) })).nodes[0].config.text).toBe('');
      expect(load(file({ text: long('{{custom:a}} ') })).missing).toHaveLength(1000);
      expect(taken({ text: 'see app.example.test/api/media/object?key=1' }, 'send_message').config).toEqual({ text: 'see ' });
    });
  });

  it('very deep JSON, reserved names and control characters', () => {
    const deep = JSON.parse(`${'['.repeat(200_000)}${']'.repeat(200_000)}`);
    for (const bad of [deep, { ...file({}), x: deep }, JSON.parse('{"a":{"__proto__":{"admin":true}}}'), { constructor: 1 }, { a: ['\u0000'] }, { a: '\ud800' }, { 'a\u0001': 1 }]) expect(codeOf(() => checkJson(bad))).toBe('invalid_file');
    expect(codeOf(() => checkJson(file({ text: 'नमस्ते 👩‍👩‍👧\n\t' })))).toBe('fine');
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });
});

describe('[SEC-03][DUR-01] what a file could not bring over is never silently empty when the flow goes live', () => {
  /** The same config as somebody in the first workspace would have it, with every field in use. */
  const full = (type: string, config: object): object => ({ ...config, ...({ assign_agent: { agent_id: MEMBER }, handoff: { assign_to: MEMBER }, google_sheets: { spreadsheet_id: 'sheet' }, ad_click: { ad_ids: ['1202'] }, conversation_assigned: { agent_id: MEMBER },
    ig_comment: { media_ids: ['179'], next_after: '2026-12-01T00:00:00Z', caption_code: 'bxab12' }, ig_shared_post: { media_ids: ['179'] }, ig_story_reply: { story_ids: ['179'] },
    api_request: { url: 'https://api.example/hooks/abcdef', params: [{ key: 'page', value: '1' }], headers: [{ key: 'Authorization', value: 'k' }], body: '{"a":1}' },
    condition: { subject: 'contact_field', subject_key: 'phone', operator: 'equals', value: '+919876543210' } } as Record<string, object>)[type], ...(type.startsWith('ig_') && Object.hasOwn(TRIGGER_FIELDS, type) || type === 'default_reply' ? { instagram_account_id: MEMBER } : {}) });
  /** Worked out again by the app, or a copy of something else that is looked up. */
  const AGAIN = /^(template|resolved_media_id|code_after)$/;
  const leaves = (value: unknown, path = ''): [string, unknown][] => (value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => leaves(item, path ? `${path}.${key}` : key)) : [[path, value]]);
  const at = (config: unknown, path: string) => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], config);
  const nothing = () => ({ reason: 'no_match' as const });
  /** Every value of `source` that is not in `loaded` has a mark on it, or on a list or object around it. */
  const silent = (source: object, loaded: object) => { const open = openToFill(loaded); return leaves(source).filter(([path, value]) => value !== undefined && value !== '' && !AGAIN.test(path) && at(loaded, path) !== value && !open.some((mark) => path === mark || path.startsWith(`${mark}.`))).map(([path]) => path); };
  const refused = (out: LoadedFlow) => validateFlowForActivation({ name: out.name, trigger_type: out.triggers[0].trigger_type, trigger_config: out.triggers[0].config, extra_triggers: out.triggers.slice(1).map((t) => t), entry_node_id: out.entry, fallback_policy: out.settings, channel_scope: out.channel },
    out.nodes).filter((i) => i.code === 'toFill' && i.severity === 'error').map((i) => (i.scope === 'node' ? `${i.node_key} ${i.field}` : i.field));
  const loadWith = (source: FileFlowSource, names: typeof nameOf, lookup: Parameters<typeof readFlowFile>[1]) => { const file = JSON.parse(JSON.stringify(buildFlowFile([source], names))); checkJson(file); return clean(readFlowFile(file, lookup)[0]); };

  // In the workspace that saves the thing is gone (no name), or in the one that loads (no match).
  const cases = [['gone before saving', () => undefined], ['not found when loading', nameOf]] as const;
  it.each(IMPLEMENTED_NODE_TYPES)('step %s', (type) => {
    for (const [why, names] of cases) {
      const config = full(type, STEPS[type]), out = loadWith(step(type, config), names, nothing);
      expect(silent(config, out.nodes[0].config), why).toEqual([]);
      expect(refused(out), why).toEqual([...new Set(out.missing.map((m) => `it ${m.field}`))]);
      expect(out.missing.every((m) => m.reason === 'left_out' || m.kind === 'workspace_field' || why === cases[1][0])).toBe(true);
    }
    // With everything found, only what never is in a file is left to do.
    const all = loadWith(step(type, STEPS[type]), nameOf, find);
    expect([refused(all), Object.hasOwn(all.nodes[0].config, 'to_fill')]).toEqual([[], false]);
  });

  it.each(FLOW_TRIGGER_TYPES)('trigger %s, first and further', (type) => {
    for (const [why, names] of cases) {
      const config = full(type, TRIGGERS[type]);
      const out = loadWith(flow({ channel_scope: 'instagram', trigger_type: type, trigger_config: config, extra_triggers: [{ trigger_type: type, config: { ...config, other: 1 } }] }), names, nothing);
      for (const [i, trigger] of out.triggers.entries()) expect(silent(config, trigger.config), `${why} ${i}`).toEqual([]);
      const fields = [...new Set(out.missing.map((m) => m.field))];
      expect(refused(out), why).toEqual([...fields.map((field) => `trigger_config.${field}`), ...fields.map((field) => `extra_triggers.0.config.${field}`)]);
    }
    expect(refused(loadWith(flow({ trigger_type: type, trigger_config: TRIGGERS[type] }), nameOf, find))).toEqual([]);
  });

  it('the restrictions that would open a trigger to everybody', () => {
    const open = (trigger_type: string, trigger_config: object) => loadWith(flow({ trigger_type, trigger_config }), nameOf, nothing).triggers[0].config;
    expect(open('schedule', { schedule: '0 9 * * *', timezone: 'UTC', audience: { type: 'all', excludeTagIds: [id('tag')] } })).toMatchObject({ audience: { type: 'all', excludeTagIds: [] }, to_fill: { 'audience.excludeTagIds': true } });
    expect(open('ad_click', { ad_ids: ['1202'] })).toEqual({ to_fill: { ad_ids: true } });
    expect(open('form_submitted', { form_id: id('form') })).toEqual({ to_fill: { form_id: true } });
    expect(open('deal_stage_changed', { pipeline_id: id('pipeline'), to_stage_id: id('stage') })).toEqual({ to_fill: { pipeline_id: true, to_stage_id: true } });
    // A choice this version does not know, for example in a file of a newer one.
    expect(open('ig_comment', { post_scope: 'someday' })).toEqual({ to_fill: { post_scope: true } });
    expect(load({ format: 'bodhinox-flows', version: 1, flows: [{ name: 'F', channel: 'instagram', triggers: [{ type: 'ig_comment', settings: { post_scope: 'someday' } }], steps: [], settings: { entry_limit: 'sometimes' } }] }))
      .toMatchObject({ triggers: [{ config: { to_fill: { post_scope: true } } }], settings: { to_fill: { entry_limit: true } } });
  });

  it("the flow's number and its own settings", () => {
    const out = loadWith(flow({ whatsapp_config_id: MEMBER, fallback_policy: { on_unknown_reply: 'reprompt', fallback_message: { text: 'T', media_type: 'image', media_url: '/api/media/object?key=x' } } }), nameOf, find);
    expect(out.settings).toEqual({ on_unknown_reply: 'reprompt', fallback_message: { text: 'T', media_type: 'image', media_url: '' }, to_fill: { number: true, 'fallback_message.media_url': true } });
    expect(refused(out)).toEqual(['number', 'fallback_policy.fallback_message.media_url']);
    // Only WhatsApp flows have a number; the note does not ask for one elsewhere (to-fill-note.tsx).
    for (const channel of ['instagram', 'webchat', 'messenger'] as const) expect(refused({ ...out, channel }), channel).toEqual(['fallback_policy.fallback_message.media_url']);
    // Notes are only named: nothing runs with them.
    expect(loadWith(flow({ canvas_notes: [{ id: 'n', text: SECRET, x: 1, y: 2 }] }), nameOf, find)).toMatchObject({ settings: {}, missing: [{ field: 'notes.0.text' }] });
  });

  it('stays through being saved to a file and loaded again, for every step and trigger', () => {
    const again = (out: LoadedFlow): FileFlowSource => flow({ channel_scope: out.channel, trigger_type: out.triggers[0].trigger_type, trigger_config: out.triggers[0].config, fallback_policy: out.settings, entry_node_id: out.entry, nodes: out.nodes.map((n) => node(n.node_key, n.node_type, n.config)) });
    const sorted = (config: object) => openToFill(config).sort();
    for (const type of IMPLEMENTED_NODE_TYPES) {
      const once = loadWith(step(type, full(type, STEPS[type])), nameOf, nothing), twice = loadWith(again(once), () => undefined, nothing);
      expect(sorted(twice.nodes[0].config), type).toEqual(sorted(once.nodes[0].config));
      expect(withToFill(twice.nodes[0].config, {}), type).toEqual(withToFill(once.nodes[0].config, {}));
    }
    for (const type of FLOW_TRIGGER_TYPES) {
      const once = loadWith(flow({ whatsapp_config_id: MEMBER, trigger_type: type, trigger_config: full(type, TRIGGERS[type]) }), nameOf, nothing), twice = loadWith(again(once), () => undefined, nothing);
      expect([sorted(twice.triggers[0].config), withToFill(twice.triggers[0].config, {})], type).toEqual([sorted(once.triggers[0].config), withToFill(once.triggers[0].config, {})]);
      expect(twice.settings).toEqual(once.settings);
    }
    // Also when an older editor took the object around it away.
    expect(loadWith(flow({ trigger_type: 'schedule', trigger_config: { schedule: '0 9 * * *', to_fill: { 'audience.excludeTagIds': true } } }), nameOf, nothing).triggers[0].config).toMatchObject({ to_fill: { 'audience.excludeTagIds': true } });
  });
});
