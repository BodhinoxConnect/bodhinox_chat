// The packages in integrations/ live outside the app's build, so this holds their shared list and the samples they
// carry against the app's own events, scopes and routes.
import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

import { API_SCOPES } from '@/lib/api-keys/scopes';
import { WEBHOOK_EVENT_SCOPE, WEBHOOK_EVENTS, type WebhookEvent } from '@/lib/webhooks/events';
import { buildSampleEnvelope } from '@/lib/webhooks/samples';
import { RECOMMENDED_SCOPES } from './config';

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const operations = json('integrations/operations.json') as {
  triggers: { event: WebhookEvent; channels: boolean }[];
  actions: { key: string; method: string; path: string; scope: string }[];
  dropdowns: { path: string; scope: string }[];
};

// Railway's Wait for CI skips the production deploy when any workflow on main's commit fails.
it('the packages\' checks run on pull requests, never on a push to main', () => {
  const workflow = readFileSync('.github/workflows/integrations.yml', 'utf8');
  expect(workflow).toMatch(/^  pull_request:/m);
  expect(workflow).not.toMatch(/^\s*push:/m);
});

// Its dependencies have advisories without a compatible fix; Dependabot's failed update on main skips the deploy too.
it('the Zapier CLI is not a dependency: only "validate" fetches it', () => {
  expect(Object.keys(json('integrations/zapier/package-lock.json').packages)).not.toContain('node_modules/zapier-platform-cli');
});

it('offers only events that exist, with a channel choice for exactly the conversation events', () => {
  for (const { event, channels } of operations.triggers) {
    expect(WEBHOOK_EVENTS).toContain(event);
    expect(channels, event).toBe(WEBHOOK_EVENT_SCOPE[event] === 'conversation');
  }
});

it('calls only routes that exist, under the scope the route asks for', () => {
  for (const { method, path, scope } of [...operations.actions, ...operations.dropdowns.map((d) => ({ ...d, method: 'GET' }))]) {
    const file = `src/app/api/v1${path.split('?')[0].replace('{id}', '[id]')}/route.ts`;
    expect(existsSync(file), file).toBe(true);
    const source = readFileSync(file, 'utf8');
    expect(source, file).toContain(`export const ${method} = withApiLog(`);
    expect(source, file).toContain(`requireApiKey(request, '${scope}')`);
    expect(API_SCOPES).toContain(scope);
  }
});

it('recommends exactly the scopes the packages use', () => {
  const used = ['webhooks:manage', ...operations.actions.map((a) => a.scope), ...operations.dropdowns.map((d) => d.scope)];
  expect([...RECOMMENDED_SCOPES].sort()).toEqual([...new Set(used)].sort());
});

it('the Zapier package carries the samples the API gives', () => {
  expect(json('integrations/zapier/lib/samples.json')).toEqual(JSON.parse(JSON.stringify(Object.fromEntries(
    operations.triggers.map(({ event }) => [event, buildSampleEnvelope(event, '00000000-0000-4000-8000-000000000099')])))));
});
