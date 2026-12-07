// Home's channel checklist: tabs per channel, step cards that open the real
// setup screens, Instagram's next moves folded into the same card, and the
// "Start from a template" row for the selected channel.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));

import { completedSteps, HomeChecklist, onboardingSteps, type OnboardingProgress } from './onboarding-checklist';
import { galleryHref, starterTemplates } from './template-carousel';

const both = onboardingSteps(['whatsapp', 'instagram']);
const progress = (patch: Partial<OnboardingProgress>): OnboardingProgress => ({
  channels: ['whatsapp'],
  admin: true,
  done: new Set(),
  moves: null,
  setupDismissed: false,
  movesDismissed: false,
  dismissSetup: () => {},
  dismissMoves: () => {},
  ...patch,
});
const render = (p: OnboardingProgress, canCreate = true) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <HomeChecklist progress={p} canCreate={canCreate} />
    </NextIntlClientProvider>,
  );

describe('HomeChecklist', () => {
  it('shows a WhatsApp workspace its steps as cards linking to the setup screens, without channel tabs', () => {
    const html = render(progress({ done: completedSteps({ whatsapp: 1 }, both) }));
    expect(html).toContain('data-testid="onboarding-checklist"');
    expect(html).toContain('Get started');
    expect(html).toContain('1 of 5 done');
    expect(html).toMatch(/data-onboarding-step="whatsapp" data-done="true"[^>]*href="\/settings\?tab=whatsapp"/);
    expect(html).toMatch(/data-onboarding-step="contacts" class="[^"]*" href="\/contacts"/);
    expect(html).toMatch(/data-onboarding-step="templates" class="[^"]*" href="\/templates"/);
    expect(html).not.toContain('role="radiogroup"');
  });

  it('gives each channel a tab and opens on the one still being set up', () => {
    const html = render(progress({
      channels: ['whatsapp', 'instagram'],
      done: completedSteps({ whatsapp: 1, contacts: 1, templates: 1, automation: 1, team: 2 }, both),
    }));
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('>WhatsApp<');
    expect(html).toContain('>Instagram<');
    expect(html).toContain('data-channel="instagram"');
    expect(html).toContain('data-onboarding-step="instagramConnect"');
    expect(html).not.toContain('data-onboarding-step="whatsapp"');
  });

  it('turns into compact next moves once Instagram is set up (one card, not two)', () => {
    const done = completedSteps({ instagramConnect: 1, instagramAllowMessages: 1, instagramCommentAutomation: 1, automation: 1, team: 2 }, both);
    const html = render(progress({
      channels: ['instagram'],
      done,
      moves: [
        { key: 'menu', done: true, href: '/instagram/menu' },
        { key: 'refLink', done: false, href: '/instagram/ref-links' },
      ],
    }));
    expect(html).toContain('data-testid="next-moves"');
    expect(html).toContain('Next moves');
    expect(html).toContain('1 of 2 done');
    expect(html).not.toContain('data-testid="onboarding-checklist"');
    expect(html.match(/data-testid="home-checklist"/g)).toHaveLength(1);
  });

  it('offers three starters for the selected channel and a link to the full gallery', () => {
    const html = render(progress({ setupDismissed: true }));
    expect(html).toContain('Start from a template');
    expect(starterTemplates('whatsapp')).toHaveLength(3);
    for (const slug of starterTemplates('whatsapp')) expect(html).toContain(`href="/whatsapp/automations/new?template=${slug}"`);
    expect(html).toContain('href="/automation?channel=whatsapp"');
    // The gallery opened straight from Home (?new=1) waits for P3; until then the channel's list.
    expect(galleryHref('instagram')).toBe('/automation?channel=instagram');
    expect(html).not.toContain('new=1');
    expect(starterTemplates('instagram').every((slug) => slug !== 'follow_up_reminder')).toBe(true);
  });

  it('names the AI on Home "Khaga AI" in every language, and has no AI workspace row', async () => {
    const langs = ['en', 'es', 'ko', 'pt'] as const;
    for (const lang of langs) {
      const dashboard = (await import(`../../../messages/${lang}.json`)).default.Dashboard;
      expect(dashboard.business.aiHandled).toContain('Khaga AI');
      expect(dashboard.nextMoves.aiComments).toContain('Khaga AI');
      expect(dashboard.page).not.toHaveProperty('aiTitle');
      expect(dashboard.page).not.toHaveProperty('openAi');
    }
    const html = render(progress({
      channels: ['instagram'],
      done: completedSteps({ instagramConnect: 1, instagramAllowMessages: 1, instagramCommentAutomation: 1, automation: 1, team: 2 }, both),
      moves: [{ key: 'aiComments', done: false, href: '/instagram/comments' }],
    }));
    expect(html).toContain('Reply to comments with Khaga AI');
  });

  it('shows nothing while loading, or once dismissed for someone who cannot create automations', () => {
    expect(render(progress({ done: null }))).toBe('');
    expect(render(progress({ setupDismissed: true }), false)).toBe('');
  });
});
