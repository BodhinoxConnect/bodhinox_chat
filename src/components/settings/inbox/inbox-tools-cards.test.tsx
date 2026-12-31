// A04: the closing reasons, inbox rules and quiet messages cards: what they send, their texts for every refusal, and that they
// stay away while the server does not offer them.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import en from '../../../../messages/en.json';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { OTHER_CARD_INBOX_KEYS } from '@/types';
import { closeReasonErrorKey, movedIds } from './close-reasons-card';
import { goneConditions, ruleBody, ruleErrorKey } from './inbox-rules-card';
import { QuietMessagesCard, QuietMessagesView, withQuietKind } from './quiet-messages-card';
import { ownSettingBody, saveInboxSetting } from './save-inbox-setting';

const stored = {
  timezone: 'Asia/Kolkata', working_hours: {}, auto_resolve_after_hours: 2, auto_resolve_after_minutes: 90, close_reason_mode: 'compulsory',
  instagram_quiet_messages: ['shared_post'], away_reply_mode: 'note', agent_visibility: 'assigned',
} as unknown as WorkspaceInboxSettings;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ inboxSettings: en.inboxSettings, Inbox: en.Inbox, UiKit: en.UiKit }} timeZone="UTC">{node}</NextIntlClientProvider>);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => { h.authFetch.mockReset(); });

describe('saving one inbox setting', () => {
  it('leaves the other cards\' settings out and keeps the closing time as stored', () => {
    const body = ownSettingBody(stored, { instagram_quiet_messages: [] });
    for (const key of OTHER_CARD_INBOX_KEYS) if (key !== 'instagram_quiet_messages') expect(body, key).not.toHaveProperty(key);
    expect(body).toMatchObject({ instagram_quiet_messages: [], auto_resolve_after_minutes: 90, auto_resolve_after_hours: 2 });
  });

  it('builds the change on what is stored now, not on what the card read earlier', async () => {
    h.authFetch.mockResolvedValueOnce(answer({ settings: stored })).mockResolvedValueOnce(answer({ settings: stored }));
    await saveInboxSetting((now) => ({ instagram_quiet_messages: withQuietKind(now.instagram_quiet_messages, 'story_emoji', true) }));
    expect(JSON.parse(h.authFetch.mock.calls[1][1].body).instagram_quiet_messages).toEqual(['story_emoji', 'shared_post']);
  });

  it('fails with the server\'s code', async () => {
    h.authFetch.mockResolvedValueOnce(answer({ settings: stored })).mockResolvedValueOnce(answer({ code: 'close_reason_needed' }, 400));
    await expect(saveInboxSetting(() => ({ close_reason_mode: 'compulsory' }))).rejects.toThrow('close_reason_needed');
  });
});

describe('texts for refusals', () => {
  // The codes the routes answer with (see their header comments).
  const codes = (key: (code: string) => string | null, list: string[], texts: Record<string, string>) => {
    for (const code of list) {
      expect(key(code), code).toBe(`errors.${code}`);
      expect(texts[code], code).toBeTruthy();
    }
    expect(key('anything_else')).toBeNull();
  };
  it('has one for every closing reason code', () => codes(closeReasonErrorKey,
    ['invalid_name', 'invalid_order', 'not_found', 'name_taken', 'limit', 'last_reason', 'close_reason_needed'], en.inboxSettings.closeReasons.errors));
  it('has one for every rule code a person can meet', () => codes(ruleErrorKey,
    ['invalid_name', 'invalid_conditions', 'invalid_label', 'invalid_order', 'ignore_needs_sender', 'unknown_label', 'unknown_tag', 'unknown_number',
      'unknown_field', 'limit', 'conditions_masked', 'not_found'], en.inboxSettings.rules.errors));
});

describe('closing reasons and rules', () => {
  it('moves one reason', () => {
    expect(movedIds(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(movedIds(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
  });
  it('never sends whether a rule is on, and a label only for a label rule', () => {
    const rule = { name: 'x'.repeat(130), conditions: { keywords_any: ['refund'] }, labelId: 'l1' };
    expect(ruleBody({ ...rule, result: 'label' })).toEqual({ name: 'x'.repeat(120), conditions: rule.conditions, result: 'label', label_id: 'l1' });
    expect(ruleBody({ ...rule, name: 'Spammers', result: 'ignore' })).toEqual({ name: 'Spammers', conditions: rule.conditions, result: 'ignore' });
  });
  it('names what a rule needs and no longer finds, only where the whole list was read', () => {
    const conditions = { tags_any: ['t1', 'gone'], contact_fields: [{ field: 'city' as const, op: 'is_set' as const }, { custom_field_id: 'f1', op: 'is_set' as const }], whatsapp_config_id: 'n1' };
    const choices = { tags: [{ id: 't1', name: 'VIP' }], customFields: [], allTags: true, allFields: true };
    expect(goneConditions(conditions, choices, [{ id: 'n1', removed: true }])).toEqual(['errors.unknown_tag', 'errors.unknown_field', 'errors.unknown_number']);
    expect(goneConditions(conditions, { ...choices, allTags: false, allFields: false }, [])).toEqual([]);
    expect(goneConditions({ ...conditions, tags_any: ['t1'] }, { ...choices, customFields: [{ id: 'f1', field_name: 'Plan' }] }, [{ id: 'n1', removed: false }])).toEqual([]);
    expect(goneConditions({}, choices, [{ id: 'n1', removed: true }])).toEqual([]);
  });
  it('imports nothing but types from the server modules', () => {
    for (const file of ['close-reasons-card.tsx', 'inbox-rules-card.tsx', 'quiet-messages-card.tsx', 'save-inbox-setting.ts', 'rule-conditions.tsx', 'working-hours-card.tsx']) {
      const imports = readFileSync(path.join(__dirname, file), 'utf8').match(/^import[^;]*from ["']@\/lib\/inbox\/(inbox-settings|inbox-rules|close-reasons|labels|routing)["'];?$/gm) ?? [];
      for (const line of imports) expect(line, file).toMatch(/^import type /);
    }
  });
});

describe('quiet messages card', () => {
  it('renders nothing before the server offers it', () => {
    h.authFetch.mockReturnValue(new Promise(() => {}));
    expect(render(<QuietMessagesCard canEdit />)).toBe('');
  });
  it('shows three choices, the inbox\'s own view name, and is read-only for others', () => {
    const html = render(<QuietMessagesView kinds={['story_emoji']} canEdit={false} saving={false} onChange={() => {}} />);
    expect(html.match(/role="switch"/g)).toHaveLength(3);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html).toContain(`The chat stays under ${en.Inbox.conversationList.filterClosed} until`);
    expect(html).toContain(en.inboxSettings.readOnly);
  });
});
