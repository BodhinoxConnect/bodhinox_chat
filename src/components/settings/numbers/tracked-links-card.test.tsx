// Tracked links in Settings: the list with its counts, the form as the API takes it, the automation warning beside the
// tag, and the inbox badge, in every complete language.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(), createAuthClient: vi.fn() }));

import { ChatSourceBadge, ChatSourceBadgeView } from '@/components/inbox/chat-source-badge';
import { Sheet } from '@/components/ui/sheet';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';
import { MyChatLinks, MyChatLinksView } from '../my-chat-links';
import { assignOptions } from '@/lib/chat-links/assign-options';
import {
  AssigneeReportTable, BulkLinksForm, linkableNumbers, LinkDetailsView, toBody, TrackedLinkForm, TrackedLinkRows, type LinkDraft, type TrackedLink,
} from './tracked-links-card';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const render = (node: React.ReactNode, locale = 'en') => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>).replaceAll('&#x27;', "'");
const none = () => undefined;
const link = (over: Partial<TrackedLink> = {}): TrackedLink => ({
  id: 'l1', code: 'ABC2345', url: 'https://crm.test/c/ABC2345', name: 'Shop poster', whatsapp_config_id: 'n1', number: '919876543210', prefill: 'Hi',
  tag_id: 't1', tag_name: 'Walk-in', archived_at: null, created_at: '2026-12-17T00:00:00.000Z', clicks_90d: 12, chats: 1, contacts: 1, last_click_at: null,
  assign_to: null, assign_mode: 'if_unassigned', assignee_label: null, assignee_ok: false, ...over,
});
const draft = (over: Partial<LinkDraft> = {}): LinkDraft => ({ id: null, name: '', numberId: 'n1', prefill: '', tagId: '', assign: '', mode: 'if_unassigned', ...over });
const LOCALES = ['en', 'es', 'ko', 'pt', 'hi'];
const rows = (links: TrackedLink[], locale = 'en') => render(<TrackedLinkRows links={links} busy={false} onEdit={none} onDetails={none} onArchive={none} />, locale);
const number = (over: Partial<WhatsAppNumberDto>) => ({ id: 'n1', display_name: 'Support', display_phone_number: '919876543210', removed: false, accessible: true, ...over }) as WhatsAppNumberDto;

describe('tracked links card', () => {
  it('lists a link with its address, number, counts and tag', () => {
    const html = rows([link()]);
    for (const text of ['Shop poster', 'https://crm.test/c/ABC2345', '+919876543210', '12 clicks', '1 chat', 'Adds tag Walk-in', 'Copy the link Shop poster'])
      expect(html).toContain(text);
    expect(html).not.toContain('Archived');
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('says when there are more clicks than it counts (%s)', (locale) => {
    expect(rows([link({ clicks_90d: 10_001 })], locale)).toMatch(/10[,.\s]?000/);
    expect(rows([link({ clicks_90d: 10_001 })], locale)).not.toMatch(/10[,.\s]?001/);
  });

  it('says when a link is archived or its number is gone, and when there is none', () => {
    const html = rows([link({ archived_at: '2026-12-17T00:00:00.000Z', number: null })]);
    expect(html).toContain('Archived');
    expect(html).toContain('the link does not open');
    expect(rows([])).toContain('No tracked links yet');
  });

  it('warns beside the tag that adding one can start automations, and says what the code is for', () => {
    const html = render(<Sheet><TrackedLinkForm draft={draft()} numbers={[number({})]} tags={[{ id: 't1', name: 'Walk-in' }]}
      savedTagName={null} people={[]} savedAssignee={null} busy={false} onChange={none} onSave={none} /></Sheet>);
    expect(html).toContain('Adding a tag can start automations.');
    expect(html).toContain('(ref ABC2345)');
  });

  it('sends the form as the API takes it', () => {
    const body = { name: 'Poster', whatsappConfigId: 'n1', prefill: 'Hi', tagId: null, assignTo: null, assignMode: 'if_unassigned' };
    const filled = draft({ name: ' Poster ', prefill: ' Hi ' });
    expect(toBody(filled)).toEqual(body);
    expect(toBody({ ...filled, assign: 'member:u1', mode: 'always' })).toEqual({ ...body, assignTo: { mode: 'member', user_id: 'u1' }, assignMode: 'always' });
    expect(toBody({ ...filled, assign: 'team:t1' })).toEqual({ ...body, assignTo: { mode: 'team', team_id: 't1' } });
  });

  it('offers teammates who can have chats, then teams', () => {
    const member = (user_id: string, role: 'agent' | 'viewer', full_name = '') => ({ user_id, role, full_name, email: `${user_id}@x.test` });
    expect(assignOptions([member('u1', 'agent', 'Asha'), member('u2', 'viewer'), member('u3', 'agent')], [{ id: 't1', name: 'Sales' }])).toEqual([
      { value: 'member:u1', name: 'Asha', kind: 'member' }, { value: 'member:u3', name: 'u3@x.test', kind: 'member' }, { value: 'team:t1', name: 'Sales', kind: 'team' }]);
  });

  it('says who gets the chats, and when they no longer can', () => {
    const to = { mode: 'member' as const, user_id: 'u1' };
    expect(rows([link({ assign_to: to, assignee_label: 'Asha', assignee_ok: true })])).toContain('Chats go to Asha');
    expect(rows([link({ assign_to: to, assignee_label: 'Asha' })])).toContain('Asha can no longer get chats');
    expect(rows([link({ assign_to: to })])).toContain('no longer exists');
    expect(rows([link()])).not.toMatch(/Chats go to|no longer/);
  });

  it.each(LOCALES)('explains when a link assigns, in the form and for many links (%s)', (locale) => {
    const text = messages(locale).ChatLinks;
    const form = (over: Partial<LinkDraft>) => render(<Sheet><TrackedLinkForm draft={draft(over)} numbers={[number({})]} tags={[]} savedTagName={null}
      people={[{ value: 'member:u1', name: 'Asha', kind: 'member' }]} savedAssignee={null} busy={false} onChange={none} onSave={none} /></Sheet>, locale);
    expect(form({})).toContain(text.assign);
    expect(form({})).not.toContain(text.assignHint);
    expect(form({ assign: 'member:u1' })).toContain(text.modeHint.if_unassigned);
    expect(form({ assign: 'member:u1', mode: 'always' })).toContain(text.modeHint.always);
    const bulk = render(<Sheet><BulkLinksForm draft={{ target: 'teams', numberId: 'n1', prefill: '', mode: 'always' }} numbers={[number({})]} busy={false} onChange={none} onSave={none} /></Sheet>, locale);
    for (const part of [text.bulk.teams, text.bulk.desc, text.modeHint.always]) expect(bulk).toContain(part);
  });

  it.each(LOCALES)('reports per person and team (%s)', (locale) => {
    const text = messages(locale).ChatLinks;
    const counts = { links: 1, clicks_90d: 7, clicks_over: false, chats: 3, contacts: 2, assigned: 1 };
    const html = render(<AssigneeReportTable rows={[{ kind: 'member', label: 'Asha', ...counts, clicks_90d: 10_000, clicks_over: true }, { kind: 'team', label: null, ...counts }, { kind: 'none', label: null, ...counts }]} />, locale);
    for (const part of ['Asha', text.assigneeGone, text.assignNobody, text.report.assigned]) expect(html).toContain(part);
    expect(html).toMatch(/10[,.\s]?000\+/);
  });

  it('offers only numbers the member may use and WhatsApp can open', () => {
    expect(linkableNumbers([number({}), number({ id: 'a', removed: true }), number({ id: 'b', accessible: false }), number({ id: 'c', display_phone_number: null })])
      .map((n) => n.id)).toEqual(['n1']);
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has words for the details (%s)', (locale) => {
    const text = messages(locale).ChatLinks;
    const html = render(<LinkDetailsView link={link()} details={{
      pages: [{ host: 'shop.test', path: '/menu', clicks: 2 }, { host: null, path: null, clicks: 1 }],
      devices: [{ device: 'mobile', clicks: 2 }, { device: 'other', clicks: 1 }], days: [{ day: '2026-12-16', clicks: 3 }],
    }} />, locale);
    for (const part of ['shop.test/menu', text.directPage, text.device.mobile, text.device.other, text.topPages]) expect(html).toContain(part);
    expect(render(<LinkDetailsView link={link()} details={{ pages: [], devices: [], days: [] }} />, locale)).toContain(text.noClicks);
  });
});

describe('my chat links in Profile', () => {
  it('shows nothing while there are none or the switch is off', () => {
    expect(render(<MyChatLinks />)).toBe('');
    expect(render(<MyChatLinksView links={[]} />)).toBe('');
  });

  it.each([...LOCALES, 'de', 'fr', 'zh', 'ar'])('lists my links (%s)', (locale) => {
    const html = render(<MyChatLinksView links={[{ id: 'l1', name: 'Asha', url: 'https://crm.test/c/ABC2345' }]} />, locale);
    for (const part of ['Asha', 'https://crm.test/c/ABC2345', messages(locale).Settings.profile.myChatLinks.title]) expect(html).toContain(part);
    // Inside the profile form: no button may submit it.
    expect(html).not.toContain('type="submit"');
  });
});

describe('chat source badge', () => {
  it('names the link, escaped, and shows nothing until it has loaded', () => {
    const html = render(<ChatSourceBadgeView name="Poster <b>" />);
    expect(html).toContain('Came from: Poster &lt;b&gt;');
    expect(render(<ChatSourceBadge conversationId="11111111-1111-4111-8111-111111111111" />)).toBe('');
  });
});
