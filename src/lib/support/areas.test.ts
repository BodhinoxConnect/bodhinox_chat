// Khaga Support page-note areas: every data-support-area marker in src/ names an area the registry
// knows, every registry entry is used and well formed, and every source file it lists exists, so a
// note's "files" always point a developer at real code.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AREA_RE, FILE_RE, LOCATION_LIMITS } from './annotation-location';
import { moduleOfRoute, SUPPORT_AREAS } from './areas';

const ROOT = path.resolve('.');
// A few shared components take the area as a property (`area`, `supportArea`) or choose it in an expression.
const MARKER = /(?:data-support-area|\bsupportArea|\barea)="([^"]*)"|data-support-area=\{[^}]*?\?\s*'([^']+)'/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) return sourceFiles(full);
    return /\.(tsx|ts)$/.test(d.name) && !/\.test\.tsx?$/.test(d.name) ? [full] : [];
  });
}

const markers = new Map<string, string[]>();
for (const file of sourceFiles(path.join(ROOT, 'src'))) {
  if (file.endsWith(path.join('lib', 'support', 'areas.ts'))) continue;
  // <AreaScope area="..."> (src/hooks/use-area.tsx) names an area of custom roles, not a support area.
  for (const m of fs.readFileSync(file, 'utf8').replace(/<AreaScope\b[^>]*>/g, '').matchAll(MARKER)) {
    const id = m[1] ?? m[2];
    markers.set(id, [...(markers.get(id) ?? []), path.relative(ROOT, file)]);
  }
}

describe('support areas', () => {
  it('marks a useful number of areas', () => {
    expect(markers.size).toBeGreaterThanOrEqual(80);
  });

  it('lists every marker used in src/ in the registry', () => {
    expect([...markers.keys()].filter((id) => !SUPPORT_AREAS[id])).toEqual([]);
  });

  it('uses every registry entry somewhere', () => {
    expect(Object.keys(SUPPORT_AREAS).filter((id) => !markers.has(id))).toEqual([]);
  });

  it('never marks the Khaga Support panel', () => {
    expect([...markers.values()].flat().filter((f) => f.split(path.sep).join('/').startsWith('src/components/support/'))).toEqual([]);
  });

  it('keeps ids, crumbs and files within the support-link limits', () => {
    for (const [id, area] of Object.entries(SUPPORT_AREAS)) {
      expect(AREA_RE.test(id) && id.length <= LOCATION_LIMITS.area, id).toBe(true);
      expect(area.crumbs.length, id).toBeLessThanOrEqual(5);
      for (const c of area.crumbs) expect(c.length > 0 && c.length <= LOCATION_LIMITS.crumb, `${id}: ${c}`).toBe(true);
      expect(area.files.length > 0 && area.files.length <= LOCATION_LIMITS.files, id).toBe(true);
      for (const f of area.files) expect(FILE_RE.test(f) && f.length <= LOCATION_LIMITS.file, `${id}: ${f}`).toBe(true);
    }
  });

  it('lists only files that exist', () => {
    const missing = Object.entries(SUPPORT_AREAS).flatMap(([id, a]) => a.files.filter((f) => !fs.existsSync(path.join(ROOT, f))).map((f) => `${id}: ${f}`));
    expect(missing).toEqual([]);
  });

  it('maps routes to modules', () => {
    expect(moduleOfRoute('/inbox')).toBe('Inbox');
    expect(moduleOfRoute('/contacts/3f0c2a1e-7b4d-4c5a-9e8f-1a2b3c4d5e6f?tab=notes')).toBe('Contacts');
    expect(moduleOfRoute('/agents')).toBe('Khaga AI');
    expect(moduleOfRoute('/platform/tenants')).toBe('Platform console');
    expect(moduleOfRoute('/support')).toBe('Support');
    expect(moduleOfRoute('/nowhere')).toBeNull();
  });
});
