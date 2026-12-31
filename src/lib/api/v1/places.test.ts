// v3.2-e: how many slow calls run at once, for one workspace and for all.
import { describe, expect, it } from 'vitest';
import { SLOW_CALLS, slowCall } from './places';

/** A call that runs until it is told to end. */
const held = (workspace: string) => {
  let end!: (error?: Error) => void;
  const done = slowCall(workspace, () => new Promise<void>((resolve, reject) => { end = (error) => (error ? reject(error) : resolve()); }));
  return { done, end: (error?: Error) => end(error) };
};
const refused = { code: 'too_many_at_once', status: 429, headers: { 'Retry-After': '5' } };

describe('slowCall', () => {
  it('runs two at once per workspace and frees the place after an answer and after an error', async () => {
    const [one, two] = [held('a'), held('a')];
    await expect(slowCall('a', async () => 1)).rejects.toMatchObject(refused);
    expect(await slowCall('b', async () => 1)).toBe(1);
    one.end();
    await one.done;
    expect(await slowCall('a', async () => 2)).toBe(2);
    two.end(new Error('database'));
    await expect(two.done).rejects.toThrow('database');
    const again = [held('a'), held('a')];
    again.forEach((call) => call.end());
    await Promise.all(again.map((call) => call.done));
  });

  it('runs five at once for all workspaces together', async () => {
    const calls = Array.from({ length: SLOW_CALLS.all }, (_, i) => held(`all-${i}`));
    await expect(slowCall('other', async () => 1)).rejects.toMatchObject(refused);
    calls.forEach((call) => call.end());
    await Promise.all(calls.map((call) => call.done));
    expect(await slowCall('other', async () => 1)).toBe(1);
  });
});
