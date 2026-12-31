// v3.2-e: the body of a list member change, and what an error shows and logs.
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { audienceFailure, parseListChange } from './audience';

const parse = (body: unknown) => parseListChange(new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)));
const ids = (n: number) => Array.from({ length: n }, () => randomUUID());

describe('parseListChange', () => {
  it('takes ids to add and remove, each once and in lower case', () => {
    const [a, b] = ids(2);
    expect(parse({ add: [a.toUpperCase(), a], remove: [b] })).toEqual({ add: [a], remove: [b] });
    expect(parse({ remove: [b] })).toEqual({ add: [], remove: [b] });
  });
  it('takes 1,000 together and refuses 1,001', () => {
    expect(parse({ add: ids(600), remove: ids(400) }).add).toHaveLength(600);
    expect(() => parse({ add: ids(600), remove: ids(401) })).toThrow('At most 1000');
  });
  it('refuses anything else', () => {
    const id = randomUUID();
    for (const body of ['{', 'null', [], {}, { add: [] }, { add: id }, { add: ['1'] }, { add: [7] }, { add: [id], opted_in: true }, { add: [id], remove: [id] }])
      expect(() => parse(body)).toThrow();
  });
});

describe('audienceFailure', () => {
  it('logs only the code of a database error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('relation "secret" does not exist'), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '42P01' } } } });
    expect(audienceFailure(error).status).toBe(500);
    expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'Lists and segments request failed (42P01)' }));
    expect(JSON.stringify(logged.mock.calls.map((call) => call.map(String)))).not.toContain('secret');
    logged.mockRestore();
  });
});
