import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('stop removes one container with its own anonymous volume, and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-db-local-'));
  try {
    // Docker is never started: the script's child processes are only written down.
    writeFileSync(join(dir, 'record.cjs'), `require('node:child_process').spawnSync = (...args) => {
      require('node:fs').appendFileSync('calls.txt', JSON.stringify(args.slice(0, 2)) + '\\n'); return { status: 0 }; };`);
    const run = spawnSync(process.execPath, ['-r', join(dir, 'record.cjs'), resolve('scripts/test-db-local.cjs'), 'stop'],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, TEST_DB_CONTAINER: 'recorded-only' } });
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(dir, 'calls.txt'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)))
      .toEqual([['docker', ['rm', '-f', '-v', 'recorded-only']]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
