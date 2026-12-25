import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = path.resolve('scripts/setup-local.cjs');
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });

describe('scripts/setup-local.cjs', () => {
  it.each(['.env.local', '.env.test'])('stops and leaves %s alone when another tool or person made it', (file) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-local-'));
    folders.push(folder);
    const content = 'DATABASE_URL=postgresql://someone@db.example.invalid/live\n';
    fs.writeFileSync(path.join(folder, file), content);
    const result = spawnSync(process.execPath, [script], { cwd: folder, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Nothing was changed');
    expect(fs.readdirSync(folder)).toEqual([file]);
    expect(fs.readFileSync(path.join(folder, file), 'utf8')).toBe(content);
  });
});
