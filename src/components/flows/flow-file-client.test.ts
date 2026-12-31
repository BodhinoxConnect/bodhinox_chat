// A06 (127): what is refused before a file is sent, and the code of every refusal of the server.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch: fetch }));

import { FLOW_FILE_FORMAT, FLOW_FILE_LIMITS, FLOW_FILE_VERSION } from '@/lib/flows/flow-file-refs';
import en from '../../../messages/en.json';
import { FILE_ERRORS, fileErrorOf, loadFlowFile, readChosenFile, saveFlowFile } from './flow-file-client';

const file = (value: unknown, size?: number) => { const text = typeof value === 'string' ? value : JSON.stringify(value); return { name: 'a.json', size: size ?? text.length, text: vi.fn(async () => text) }; };
const good = { format: FLOW_FILE_FORMAT, version: FLOW_FILE_VERSION, flows: [{ name: ' One ' }, { name: 'Two' }] };
const codeOf = async (value: unknown, size?: number) => { const a = await readChosenFile(file(value, size)); return a.ok ? 'fine' : [a.error.code, a.error.detail]; };
beforeEach(() => { fetch.mockReset(); });

describe('a chosen file', () => {
  it('is read with the names of its flows', async () => {
    expect(await readChosenFile(file(good))).toEqual({ ok: true, value: { name: 'a.json', text: JSON.stringify(good), flows: ['One', 'Two'] } });
  });
  it('is refused before anything is sent', async () => {
    const big = file(good, FLOW_FILE_LIMITS.bytes + 1);
    expect(await readChosenFile(big)).toMatchObject({ ok: false, error: { code: 'file_too_large' } });
    expect(big.text).not.toHaveBeenCalled();
    expect(await codeOf('not json')).toEqual(['wrong_format', {}]);
    expect(await codeOf('null')).toEqual(['wrong_format', {}]);
    expect(await codeOf({ flows: [] })).toEqual(['wrong_format', {}]);
    expect(await codeOf({ ...good, version: 99 })).toEqual(['unsupported_version', {}]);
    expect(await codeOf({ ...good, flows: [] })).toEqual(['invalid_file', {}]);
    expect(await codeOf({ ...good, flows: Array(FLOW_FILE_LIMITS.flows + 1).fill({ name: 'x' }) })).toEqual(['too_many_flows', { max: FLOW_FILE_LIMITS.flows }]);
    expect(await codeOf({ ...good, flows: [{ name: 'x' }, null] })).toEqual(['invalid_flow', { flow_number: 2 }]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('a refusal', () => {
  it('has its own text for every code of the server, and for no answer', () => {
    const routes = ['export', 'import'].map((r) => readFileSync(`src/app/api/flows/${r}/route.ts`, 'utf8')).join() + readFileSync('src/lib/flows/flow-file-http.ts', 'utf8') + readFileSync('src/lib/flows/flow-file.ts', 'utf8');
    for (const code of FILE_ERRORS) expect(routes, code).toContain(code);
    expect(Object.keys(en.Flows.file.errors).sort()).toEqual([...FILE_ERRORS, 'invalid_flow', 'busy', 'forbidden', 'failed', 'unclear'].sort());
  });
  it('is read from the answer; a code nobody knows is a plain failure', () => {
    expect(fileErrorOf(400, { code: 'unknown_step', flow: 'A', step_type: 'x', deep: {} })).toEqual({ code: 'unknown_step', detail: { code: 'unknown_step', flow: 'A', step_type: 'x' } });
    expect(fileErrorOf(400, { code: 'invalid_file', flow_number: 3 }).code).toBe('invalid_flow');
    expect([[429, null], [403, {}], [401, {}], [413, null], [500, { code: 'toString' }]].map(([s, b]) => fileErrorOf(s as number, b).code)).toEqual(['busy', 'forbidden', 'forbidden', 'file_too_large', 'failed']);
  });
  it('tells a lost answer of a load from one of a save: the flows may be there', async () => {
    fetch.mockRejectedValue(new Error('offline'));
    expect(await loadFlowFile('{}')).toMatchObject({ ok: false, error: { code: 'unclear' } });
    expect(await saveFlowFile(['a'])).toMatchObject({ ok: false, error: { code: 'failed' } });
    fetch.mockResolvedValue({ ok: false, status: 502, json: async () => ({}) });
    expect(await loadFlowFile('{}')).toMatchObject({ ok: false, error: { code: 'unclear' } });
  });
});
