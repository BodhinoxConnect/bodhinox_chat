import React from 'react';
import { readdirSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ canEditSettings: true }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { savedVariableMap, templateVariables } from './commerce-rules-editor';
import { CommerceFollowupsEditor, FollowupsList, fromFollowupDraft, toFollowupDraft, type FollowupsView } from './commerce-followups-editor';

const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const step = { template_name: 'cart_2', template_language: 'en', delay_minutes: 1440, variable_map: { '1': 'customer_name' } };
const list = (view: Partial<FollowupsView>, canEdit = true, locale = 'en') =>
  render(<FollowupsList view={{ enabled: true, rule_exists: true, steps: [], ...view }} canEdit={canEdit} onOpen={() => {}} />, locale);

it('template labels replace every "|", not only the first', { timeout: 60_000 }, () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  expect(files.length).toBeGreaterThan(1000);
  expect(files.filter((file) => /\.replace\(\s*(['"`])\|\1/.test(readFileSync(`src/${file}`, 'utf8')))).toEqual([]);
});

describe('reminders 2 and 3 editor', () => {
  it('renders nothing until the server says it is on', () => {
    expect(render(<CommerceFollowupsEditor source="shopify" fields={[]} fieldLabel={(f) => f} />)).toBe('');
  });

  it('asks for the first message, lists the steps and stops at two', () => {
    expect(list({ rule_exists: false })).toContain('Set up the Checkout abandoned message first.');
    const one = list({ steps: [step] });
    expect(one).toContain('Reminder 2');
    expect(one).toContain('cart_2 · 24 hours after the one before');
    expect(one).toContain('Add a reminder');
    expect(list({ steps: [step, step] })).not.toContain('Add a reminder');
    expect(list({}, false)).not.toContain('Add a reminder');
  });

  it.each(['es', 'ko', 'pt', 'hi'])('has every text in %s', (locale) => {
    expect(list({ steps: [step] }, true, locale)).not.toContain('Integrations.');
  });

  it('keeps the saved values when the template is no longer in the list (archived), in both editors', () => {
    const map = { '1': 'customer_name', '2': 'total' };
    // The first message (commerce-rules-editor.tsx).
    expect(savedVariableMap(undefined, map)).toEqual(map);
    expect(savedVariableMap({ body_text: 'Hi {{1}}' }, map)).toEqual({ '1': 'customer_name' });
    // Reminders 2 and 3.
    const saved = { ...step, variable_map: map };
    expect(fromFollowupDraft({ ...toFollowupDraft(saved), hours: '48' }, templateVariables(undefined, map, true))).toEqual({ ...saved, delay_minutes: 2880 });
    expect(templateVariables(undefined, {}, true)).toBe(0);
    // Set back to "Choose template": no variable rows, although the old values are still in the draft.
    expect(templateVariables(undefined, map, false)).toBe(0);
  });

  it('turns a saved step into a draft and back, and refuses a delay out of range', () => {
    expect(fromFollowupDraft(toFollowupDraft(step), 1)).toEqual(step);
    expect(fromFollowupDraft(toFollowupDraft(step), 0)).toEqual({ ...step, variable_map: {} });
    expect(fromFollowupDraft({ template: 'a|', hours: '1.5', map: { '1': '' } }, 1)).toEqual({ template_name: 'a', template_language: null, delay_minutes: 90, variable_map: {} });
    for (const hours of ['', '0.5', '169', 'x']) expect(fromFollowupDraft({ ...toFollowupDraft(step), hours }, 1)).toBeNull();
  });
});
