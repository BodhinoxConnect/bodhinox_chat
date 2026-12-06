import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// The page and the header's panel ask for `types.${n.type}` at runtime, which the literal-key messages test cannot see.
// The icons per type live in notification-meta.ts, shared by both.
it('has a translated label for every notification type with an icon, in every locale', () => {
  const meta = readFileSync(path.join(process.cwd(), 'src', 'components', 'notifications', 'notification-meta.ts'), 'utf8');
  const block = meta.match(/const TYPE_ICON[^{]*\{([^}]*)\}/)?.[1] ?? '';
  const types = [...block.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
  expect(types).toContain('billing');
  for (const locale of ['en', 'es', 'pt', 'ko']) {
    const messages = JSON.parse(readFileSync(path.join(process.cwd(), 'messages', `${locale}.json`), 'utf8'));
    for (const type of types) expect(messages.Notifications.types[type], `${locale}: Notifications.types.${type}`).toBeTruthy();
  }
});
