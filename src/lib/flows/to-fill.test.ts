// A06 (127): how the marks "still to fill in" of a loaded flow live through saves. Through the routes and versions: flow-file.integration.test.ts.
import { describe, expect, it } from 'vitest';

import { triggersForChannel } from './copy-to-channel';
import { carryToFill, keepToFill, openToFill, toFillOf, type StoredDraft } from './to-fill';
import { validateFlowForActivation } from './validate';
import { canonicalDefinition } from './versions';

const api = (headers: [string, string][], marks: string[] = [], more: object = {}) =>
  ({ method: 'GET', url: 'https://a.example', headers: headers.map(([key, value]) => ({ key, value })), ...more, ...(marks.length ? { to_fill: Object.fromEntries(marks.map((path) => [path, true])) } : {}) });
const bare = <T extends object>(config: T) => { const rest = { ...config } as Record<string, unknown>; delete rest.to_fill; return rest; };
const stored = (over: Partial<StoredDraft> = {}): StoredDraft => ({ trigger_type: 'keyword', trigger_config: { keywords: ['a'] }, extra_triggers: [], fallback_policy: {}, nodes: [], ...over });
/** What is open after an editor that knows nothing of the marks (and drops them) saved `after` over `before`. */
const open = (before: object, after: object) => openToFill(carryToFill(before, bare(after)));

describe('[SEC-03][DUR-01] a mark "still to fill in"', () => {
  it('does not touch a config without one', () => {
    const before = api([['A', '']]), after = api([['A', ''], ['B', '']]);
    expect(carryToFill(before, after)).toBe(after);
    const flow = { trigger_type: 'keyword', trigger_config: { keywords: ['a'] }, entry_node_id: 'x', fallback_policy: {}, nodes: [{ node_key: 'x', node_type: 'api_request', config: after }] };
    const saved = keepToFill(stored({ nodes: [{ node_key: 'x', node_type: 'api_request', config: before }] }), { trigger_config: flow.trigger_config, extra_triggers: [], fallback_policy: {} }, flow.nodes);
    expect(canonicalDefinition({ ...flow, ...saved.patch, nodes: saved.nodes! })).toBe(canonicalDefinition(flow));
    // Nor is an empty list of marks stored.
    expect(carryToFill({}, { a: 1, to_fill: {} })).toEqual({ a: 1 });
    expect(carryToFill({}, { a: 1, to_fill: 'x' })).toEqual({ a: 1 });
  });

  it('stays when an editor leaves it out, and goes for a field that gets a value', () => {
    const before = api([['Authorization', ''], ['B', 'x']], ['headers.0.value', 'body'], { body: '' });
    expect(open(before, before)).toEqual(['headers.0.value', 'body']);
    expect(open(before, api([['Authorization', 'k'], ['B', 'x']], [], { body: ' ' }))).toEqual(['body']);
    expect(open(before, api([['Authorization', 'k']], [], { body: 'b' }))).toEqual([]);
    // A cut address is not filled in as long as it is the same or empty.
    const cut = { url: 'https://hooks.example/services', to_fill: { url: true } };
    for (const [url, left] of [['https://hooks.example/services ', ['url']], ['', ['url']], ['https://hooks.example/services/T/B', []]] as const) expect(open(cut, { url })).toEqual(left);
    // A list that lost an entry: another choice fills it in, the same or an empty one does not.
    const audience = (excludeTagIds?: string[]) => ({ audience: { type: 'all', excludeTagIds } });
    const lost = { ...audience(['t1', 't3']), to_fill: { 'audience.excludeTagIds': true } };
    for (const [ids, left] of [[['t1', 't3'], 1], [['t3'], 1], [[], 1], [undefined, 1], [['t1', 't2'], 0]] as const) expect(open(lost, audience(ids && [...ids]))).toHaveLength(left);
    expect(open(lost, {})).toEqual(['audience.excludeTagIds']);
    expect(open(lost, { audience: { type: 'tags', tagIds: ['t9'] } })).toEqual(['audience.excludeTagIds']);
  });

  it('follows its row when rows are moved, added or deleted', () => {
    const before = api([['A', ''], ['B', 'x'], ['C', '']], ['headers.0.value']);
    expect(open(before, api([['B', 'x'], ['A', ''], ['C', '']]))).toEqual(['headers.1.value']);
    expect(open(before, api([['N', 'n'], ['A', ''], ['B', 'x'], ['C', '']]))).toEqual(expect.arrayContaining(['headers.1.value']));
    // Both could be it: both are marked, never the wrong one alone.
    expect(open(before, api([['C', ''], ['B', 'x'], ['A', '']]))).toEqual(['headers.0.value', 'headers.2.value']);
    // C is as it was, so it is not marked.
    expect(open(before, api([['A2', ''], ['B', 'x'], ['C', '']]))).toEqual(['headers.0.value']);
    expect(open(api([['A', ''], ['B', 'x']], ['headers.0.value']), api([['B', 'x']]))).toEqual([]);
    const actions = (...list: object[]) => ({ actions: list });
    const tag = { type: 'add_tag', tag_id: '' }, note = { type: 'notify_team', note: 'N' };
    const marked = { ...actions(tag, note), to_fill: { 'actions.0.tag_id': true } };
    expect(open(marked, actions(note))).toEqual([]);
    expect(open(marked, actions(note, tag))).toEqual(['actions.1.tag_id']);
    const cards = (...list: string[][]) => ({ cards: list.map((urls) => ({ title: 'T', buttons: urls.map((url) => ({ type: 'web_url', title: 'Open', url })) })) });
    expect(open({ ...cards(['', 'https://x'], ['https://y']), to_fill: { 'cards.0.buttons.0.url': true } }, cards(['https://y'], ['', 'https://x']))).toEqual(['cards.1.buttons.0.url']);
    // A name in the config may hold a dot.
    const sms = (value: string) => ({ values: { 'cust.name': { type: 'static', value } } });
    expect([open({ ...sms(''), to_fill: { 'values.cust.name.value': true } }, sms('')), open({ ...sms(''), to_fill: { 'values.cust.name.value': true } }, sms('x'))]).toEqual([['values.cust.name.value'], []]);
  });

  it('goes when a member confirms the field, for exactly that field, and is stored without the answer', () => {
    const nodes = (config: object) => [{ node_key: 'x', node_type: 'api_request', config }];
    const before = api([['A', ''], ['B', '']], ['headers.0.value', 'headers.1.value']);
    const save = (config: object, was: object = before) => keepToFill(stored({ nodes: nodes(was) }), {}, nodes(config)).nodes![0].config;
    const answered = { ...before, to_fill: { 'headers.0.value': false, 'headers.1.value': true } };
    expect(save(answered)).toEqual({ ...before, to_fill: { 'headers.1.value': true } });
    expect(save({ ...before, to_fill: { 'headers.0.value': false, 'headers.1.value': false } })).toEqual(bare(before));
    // Sent again after it was stored: still answered.
    expect(save(answered, { ...before, to_fill: { 'headers.1.value': true } })).toEqual({ ...before, to_fill: { 'headers.1.value': true } });
    // In the editor the answer stays for later changes of other fields, but does not move to another row or value.
    expect(toFillOf(carryToFill(answered, { ...answered, method: 'POST' }))).toEqual(answered.to_fill);
    expect(toFillOf(carryToFill(answered, { ...answered, headers: [{ key: 'B', value: '' }] }))).toEqual({ 'headers.0.value': true });
    // Only `false` is an answer.
    for (const no of [null, 0, 'false', {}]) expect(save({ ...before, to_fill: { 'headers.0.value': no, 'headers.1.value': no } })).toEqual(before);
  });

  it('comes along with a pasted or duplicated step, and an old copy of it does not come back', () => {
    const step = (node_key: string, config: object, node_type = 'api_request') => ({ node_key, node_type, config });
    const marked = api([['A', '']], ['headers.0.value', 'url']);
    const save = (was: object[], now: object[]) => keepToFill(stored({ nodes: was as never }), {}, now as ReturnType<typeof step>[]).nodes!.map((n) => openToFill(n.config));
    expect(save([step('x', marked)], [step('x', marked), step('x_2', marked)])).toEqual([['headers.0.value', 'url'], ['headers.0.value', 'url']]);
    // Undo brings it back, a stale copy beside a value does not; nor does one for a row that is gone.
    expect(save([step('x', bare(marked))], [step('x', marked)])).toEqual([['headers.0.value']]);
    expect(save([step('x', bare(marked))], [step('x', { ...marked, headers: [] })])).toEqual([[]]);
    // Another type of step under the same name is a new one.
    expect(save([step('x', marked)], [step('x', { text: 'T' }, 'send_message')])).toEqual([[]]);
  });

  it('comes back with an undo after the edit was saved, also on a shortened text or address', () => {
    const cut = { text: 'See ', to_fill: { text: true } }, nodes = (config: object) => [{ node_key: 'x', node_type: 'send_message', config }];
    const save = (was: object, now: object) => keepToFill(stored({ nodes: nodes(was) }), {}, nodes(now)).nodes![0].config;
    const edited = save(cut, { text: 'See https://shop.example' });
    expect(edited).toEqual({ text: 'See https://shop.example' });
    expect(save(edited, cut)).toEqual(cut);
    // A copy from before "Leave it as it is" does not.
    expect(save({ text: 'See ' }, cut)).toEqual({ text: 'See ' });
    // The same in the flow's own settings; only the number's mark is answered elsewhere.
    const policy = (text: string, ...marks: string[]) => ({ fallback_message: { text }, ...(marks.length ? { to_fill: Object.fromEntries(marks.map((path) => [path, true])) } : {}) });
    expect(keepToFill(stored({ fallback_policy: policy('See https://shop.example') }), { fallback_policy: policy('See ', 'fallback_message.text', 'number') }).patch.fallback_policy).toEqual(policy('See ', 'fallback_message.text'));
    const trigger = (keywords: string[], more: object = {}) => ({ trigger_config: { keywords, ...more } });
    expect(keepToFill(stored(trigger(['new'])), trigger(['old '], { to_fill: { 'keywords.0': true } })).patch.trigger_config).toEqual({ keywords: ['old '], to_fill: { 'keywords.0': true } });
  });

  it('stays on its trigger, whichever place it takes', () => {
    const comment = (more: object = {}, marks = true) => ({ trigger_type: 'ig_comment', config: { post_scope: 'any', ...more, ...(marks ? { to_fill: { media_ids: true } } : {}) } });
    const ref = { trigger_type: 'ig_ref', config: { refs: ['a'] } };
    const was = stored({ trigger_type: 'ig_comment', trigger_config: comment().config, extra_triggers: [ref] });
    const marks = (patch: object, from = was) => { const { patch: p } = keepToFill(from, patch as { trigger_config?: unknown; extra_triggers?: { config: unknown }[] }); return [openToFill(p.trigger_config), ...(p.extra_triggers ?? []).map((t) => openToFill(t.config))]; };
    expect(marks({ trigger_config: comment({ include_keywords: ['x'] }, false).config })).toEqual([['media_ids']]);
    expect(marks({ trigger_config: comment({ media_ids: ['1'] }, false).config })).toEqual([[]]);
    expect(marks({ trigger_type: 'ig_ref', trigger_config: ref.config, extra_triggers: [comment({}, false)] })).toEqual([[], ['media_ids']]);
    expect(marks({ trigger_type: 'manual', trigger_config: {}, extra_triggers: [] })).toEqual([[]]);
    // Two of a kind, one deleted and the other changed in one save: the marked one is meant.
    const two = stored({ trigger_type: 'ig_comment', trigger_config: comment({ include_keywords: ['one'] }, false).config, extra_triggers: [comment({ include_keywords: ['two'] })] });
    expect(marks({ trigger_config: comment({ include_keywords: ['three'] }, false).config, extra_triggers: [] }, two)).toEqual([['media_ids']]);
    // Parts that are not saved are not in the answer.
    expect(keepToFill(was, { trigger_type: 'ig_comment' })).toEqual({ patch: { trigger_type: 'ig_comment' }, nodes: undefined });
  });

  it("keeps the flow's own marks, and an old copy does not bring the number's back", () => {
    const was = stored({ fallback_policy: { on_unknown_reply: 'ignore', fallback_message: { text: 'T' }, to_fill: { number: true, 'fallback_message.media_url': true } } });
    const save = (fallback_policy: object, from = was) => openToFill(keepToFill(from, { fallback_policy }).patch.fallback_policy);
    expect(save({ on_unknown_reply: 'ignore' })).toEqual(['number', 'fallback_message.media_url']);
    expect(save({ to_fill: { number: false }, fallback_message: { media_url: 'https://x' } })).toEqual([]);
    expect(save({ to_fill: { number: true } }, stored())).toEqual([]);
  });

  it('is refused at go-live with the step and the field, whatever else is right', () => {
    const nodes = [{ node_key: 'end', node_type: 'end', config: { to_fill: { x: true, y: false } } }];
    const flow = { name: 'F', trigger_type: 'manual' as const, trigger_config: { to_fill: { ad_ids: true } }, entry_node_id: 'end', extra_triggers: [{ trigger_type: 'ig_ref', config: { to_fill: { refs: true } } }], fallback_policy: { to_fill: { number: true, max_reprompts: true } } };
    const found = (over: object = {}) => validateFlowForActivation({ ...flow, ...over }, nodes).filter((i) => i.code === 'toFill');
    expect(found()).toEqual([['trigger', 'trigger_config.ad_ids'], ['trigger', 'extra_triggers.0.config.refs'], ['flow', 'number'], ['flow', 'fallback_policy.max_reprompts'], ['node', 'x', 'end']]
      .map(([scope, field, node_key]) => ({ severity: 'error', scope, ...(node_key ? { node_key } : {}), field, code: 'toFill', message: 'The file could not bring this over. Fill it in, or choose “Leave it as it is”.' })));
    // Only WhatsApp flows have a number.
    expect(found({ channel_scope: 'instagram' }).map((i) => i.field)).not.toContain('number');
    expect(validateFlowForActivation({ ...flow, trigger_config: {}, extra_triggers: [], fallback_policy: {} }, [{ ...nodes[0], config: {} }]).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('comes along to the other channel, except for a setting that channel does not have', () => {
    const source = { trigger_type: 'default_reply', trigger_config: { frequency: 'every_time', to_fill: { instagram_account_id: true, frequency: true } }, extra_triggers: [] };
    expect(triggersForChannel(source, 'whatsapp').trigger_config).toEqual({ frequency: 'every_time', to_fill: { frequency: true } });
    expect(triggersForChannel(source, 'instagram').trigger_config).toEqual(source.trigger_config);
  });

  it('stays fast with a config made to be slow', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ title: '', description: 'd', reply_id: `r${i}` }));
    const big = { sections: [{ rows }], to_fill: Object.fromEntries(rows.flatMap((_, i) => [[`sections.0.rows.${i}.title`, true], [`x${i}.0.y`, true]])) };
    const started = Date.now();
    expect(openToFill(carryToFill(big, { sections: [{ rows: [...rows].reverse() }] }))).toHaveLength(20_000);
    carryToFill(undefined, big);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
