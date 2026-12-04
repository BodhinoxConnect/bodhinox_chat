// Stage 5 (5F) gallery filters: by goal, by trigger (a template without a
// trigger is in neither trigger filter), and the search text.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { Zap } from 'lucide-react';
import {
  AutomationGallery, entryMatches, galleryEntries, matchesGalleryFilter, TemplateGallery, type QuickCard, type TemplateSummary,
} from './template-gallery';

const template = (over: Partial<TemplateSummary>): TemplateSummary => ({
  slug: 's', name: 'Giveaway draw', description: 'Comment to enter', icon: 'Gift', category: 'instagram_growth',
  trigger_type: 'ig_comment', node_count: 5,
  meta: { goals: ['grow_followers'], trigger: 'post_comment', kind: 'flow', level: 'beginner', uses_ai: false, needs_payments: false },
  ...over,
});

describe('matchesGalleryFilter', () => {
  it('shows everything under All templates', () => {
    expect(matchesGalleryFilter(template({ meta: undefined }), { kind: 'all' }, '')).toBe(true);
  });

  it('filters by goal and by trigger', () => {
    const t = template({});
    expect(matchesGalleryFilter(t, { kind: 'goal', value: 'grow_followers' }, '')).toBe(true);
    expect(matchesGalleryFilter(t, { kind: 'goal', value: 'drive_traffic' }, '')).toBe(false);
    expect(matchesGalleryFilter(t, { kind: 'trigger', value: 'post_comment' }, '')).toBe(true);
    expect(matchesGalleryFilter(t, { kind: 'trigger', value: 'dm' }, '')).toBe(false);
  });

  it('keeps a template without a trigger, or without metadata, out of the trigger and goal filters', () => {
    const triggerless = template({ meta: { ...template({}).meta!, trigger: null } });
    for (const value of ['post_comment', 'dm', 'story_reply', 'live_comment'] as const)
      expect(matchesGalleryFilter(triggerless, { kind: 'trigger', value }, '')).toBe(false);
    expect(matchesGalleryFilter(template({ meta: undefined }), { kind: 'goal', value: 'grow_followers' }, '')).toBe(false);
  });

  it('searches the name and description, ignoring case and spaces around the query', () => {
    expect(matchesGalleryFilter(template({}), { kind: 'all' }, '  GIVEAWAY ')).toBe(true);
    expect(matchesGalleryFilter(template({}), { kind: 'all' }, 'to enter')).toBe(true);
    expect(matchesGalleryFilter(template({}), { kind: 'all' }, 'quiz')).toBe(false);
  });
});

describe('TemplateGallery layout per channel', () => {
  const render = (templates: TemplateSummary[]) =>
    renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
        <TemplateGallery templates={templates} creating={false} onUse={() => {}} />
      </NextIntlClientProvider>,
    );
  const plain = template({ slug: 'welcome_menu', name: 'Welcome menu', category: 'general', meta: undefined });
  const waStarter = template({ slug: 'wa_ai_chat', name: 'Chat with AI', category: 'general', channels: ['whatsapp'],
    meta: { goals: ['engage_audience'], trigger: 'dm', kind: 'flow', level: 'beginner', uses_ai: true, needs_payments: false } });

  it('keeps WhatsApp on the category gallery, starters first with a Details button and direct Use this', () => {
    const html = render([plain, waStarter, template({ slug: 'x', name: 'Clinic visit', category: 'health', meta: undefined })]);
    expect(html).toContain('aria-label="categoriesLabel"');
    expect(html).not.toContain('data-template=');
    expect(html.indexOf('useThis: Chat with AI')).toBeLessThan(html.indexOf('useThis: Welcome menu'));
    expect(html).toContain('details: Chat with AI');
    expect(html).not.toContain('details: Welcome menu');
  });

  it('gives a gallery with Instagram starters the filter rail', () => {
    const html = render([plain, template({ slug: 'ig', channels: ['instagram'] })]);
    expect(html).toContain('data-template="ig"');
    expect(html).toContain('byGoal');
  });
});

describe('the New automation gallery', () => {
  const quick: QuickCard = {
    id: 'welcome_message', name: 'Welcome message', description: 'Greet new people', icon: Zap,
    trigger: 'first_inbound_message', goals: ['engage_audience'], onUse: () => {},
  };
  const plain = template({ slug: 'welcome_menu', name: 'Welcome menu', category: 'general', trigger_type: 'keyword', meta: undefined });
  const starter = template({ slug: 'giveaway', meta: { ...template({}).meta!, kind: 'quick', recommended: true } });
  const all = { goal: 'all', trigger: 'all', query: '' };

  it('labels each card Quick or Flow and puts recommended starters first, quick cards before older templates', () => {
    const entries = galleryEntries([plain, starter], [quick]);
    expect(entries.map((e) => [e.key, e.kind])).toEqual([
      ['template:giveaway', 'quick'], ['quick:welcome_message', 'quick'], ['template:welcome_menu', 'flow'],
    ]);
  });

  it('filters by goal, use case, trigger and search', () => {
    const [giveaway, welcome, menu] = galleryEntries([plain, starter], [quick]);
    expect(entryMatches(giveaway, { ...all, goal: 'goal:grow_followers' })).toBe(true);
    expect(entryMatches(welcome, { ...all, goal: 'goal:grow_followers' })).toBe(false);
    expect(entryMatches(menu, { ...all, goal: 'category:general' })).toBe(true);
    expect(entryMatches(welcome, { ...all, goal: 'category:general' })).toBe(false);
    expect(entryMatches(welcome, { ...all, trigger: 'first_inbound_message' })).toBe(true);
    expect(entryMatches(menu, { ...all, trigger: 'first_inbound_message' })).toBe(false);
    expect(entryMatches(menu, { ...all, query: ' WELCOME ' })).toBe(true);
  });

  it('shows the scratch card first, then a Use this button on every card', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
        <AutomationGallery templates={[plain]} quick={[quick]} creating={false} onUse={() => {}} leading={<span>SCRATCH</span>} />
      </NextIntlClientProvider>,
    );
    expect(html.indexOf('SCRATCH')).toBeLessThan(html.indexOf('data-gallery-card'));
    expect(html).toContain('useThis: Welcome message');
    expect(html).toContain('useThis: Welcome menu');
    expect(html).toContain('data-kind="quick"');
    expect(html).toContain('data-kind="flow"');
  });
});
