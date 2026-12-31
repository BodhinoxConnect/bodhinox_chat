// Stage 1 channel separation: each channel has its own Settings page (with its
// on/off switch), which always stays in the rail; WhatsApp's templates tab is
// hidden while WhatsApp is off. The old "All channels" and Appearance pages are
// gone and their links open WhatsApp and Your profile.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { SettingsRail } from './settings-rail';
import { CHANNEL_SECTIONS, hiddenSections, isRailSection, messengerHidden, railSection, resolveSection, SECTION_META, SETTINGS_SECTIONS, visibleSection,
  webchatHidden } from './settings-sections';
import { CHANNELS_SETTINGS_PATH, channelSettingsPath } from '@/lib/channels/routes';

const render = (hidden?: ReadonlySet<(typeof SETTINGS_SECTIONS)[number]>) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <SettingsRail active="workspace" onSelect={() => {}} hidden={hidden} />
    </NextIntlClientProvider>,
  );

describe('settings sections per channel', () => {
  it('opens WhatsApp for the old channels settings path, and each channel at its own path', () => {
    expect(SETTINGS_SECTIONS).not.toContain('channels');
    expect(resolveSection(new URLSearchParams(CHANNELS_SETTINGS_PATH.split('?')[1]).get('tab'))).toBe('whatsapp');
    for (const channel of ['whatsapp', 'instagram'] as const)
      expect(resolveSection(new URLSearchParams(channelSettingsPath(channel).split('?')[1]).get('tab'))).toBe(channel);
  });

  it('hides nothing until the channel state is known, or when both channels are on', () => {
    expect([...hiddenSections(null)]).toEqual([]);
    expect([...hiddenSections(['whatsapp', 'instagram'])]).toEqual([]);
  });

  it('hides only WhatsApp\'s templates for an Instagram-only workspace, and nothing for a WhatsApp-only one', () => {
    expect([...hiddenSections(['instagram'])]).toEqual(['templates']);
    expect([...CHANNEL_SECTIONS.whatsapp]).toEqual(['templates']);
    expect([...hiddenSections(['whatsapp'])]).toEqual([]);
  });

  it('keeps a switched-off channel\'s own page open, and sends a hidden templates link to WhatsApp', () => {
    expect(visibleSection(resolveSection('instagram'), hiddenSections(['whatsapp']))).toBe('instagram');
    expect(visibleSection(resolveSection('whatsapp'), hiddenSections(['instagram']))).toBe('whatsapp');
    expect(visibleSection(resolveSection('members'), hiddenSections(['instagram']))).toBe('members');
    expect(visibleSection(resolveSection('templates'), hiddenSections(['instagram']))).toBe('whatsapp');
  });

  it('opens Your profile for the old Appearance link', () => {
    expect(SETTINGS_SECTIONS).not.toContain('appearance');
    expect(resolveSection('appearance')).toBe('profile');
  });

  it('opens the permissions table where it is: a tab of Team members, or Roles with custom roles on', () => {
    expect(resolveSection('permissions')).toBe('members');
    expect(resolveSection('permissions', true)).toBe('roles');
  });

  it('opens Plan & billing for the link in billing notices', () => {
    expect(resolveSection('billing')).toBe('plan');
  });
});

describe('SettingsRail', () => {
  it('lists the groups and one entry per channel (ManyChat\'s rail), with no Overview entry', () => {
    const html = render();
    for (const group of ['you', 'workspace', 'channels', 'inbox', 'khaga', 'shop', 'connections']) expect(html).toContain(`Settings.groups.${group}`);
    for (const group of ['billing', 'automation', 'extensions']) expect(html).not.toContain(`Settings.groups.${group}`);
    // Templates is one screen under Campaigns; Settings no longer lists a copy.
    expect(html).not.toContain('Settings.sections.templates');
    expect(html).not.toContain('Settings.sections.overview');
    for (const section of ['whatsapp', 'instagram', 'workspace', 'integrations', 'payments', 'audit-log', 'inbox', 'assignment', 'quick-replies', 'media',
      'conversion-events', 'shop-store', 'shop-selling', 'shop-customers', 'shop-other', 'ai-setup', 'ai-channels', 'ai-usage']) expect(html).toContain(`Settings.sections.${section}`);
    expect(html).toContain('Settings.sections.ai<');
    // Currency is part of General; invoices and billing details open from Plan & billing.
    for (const section of ['deals', 'invoices', 'billing-details']) expect(html).not.toContain(`Settings.sections.${section}<`);
    // No Appearance or "All channels" page any more.
    expect(html).not.toContain('Settings.sections.appearance');
    expect(html).not.toContain('Settings.sections.channels');
    // Meetings & shipping and the Meta ad account are cards in Integrations; Fields & tags lives in Contacts.
    expect(html).not.toContain('Settings.sections.connections');
    expect(html).not.toContain('Settings.sections.ads');
    expect(html).not.toContain('Settings.sections.fields');
  });

  it('keeps both channel pages in the rail when one is off, so it can be switched back on', () => {
    for (const enabled of [['instagram'], ['whatsapp']] as const) {
      const html = render(hiddenSections(enabled));
      expect(html).not.toContain('Settings.sections.templates');
      expect(html).toContain('Settings.sections.whatsapp');
      expect(html).toContain('Settings.sections.instagram');
    }
  });

  it('lists Inbox as Working hours, Chat assignment, then Quick replies', () => {
    const html = render();
    const at = (section: string) => html.indexOf(`Settings.sections.${section}<`);
    expect(at('inbox')).toBeGreaterThan(-1);
    expect(at('inbox')).toBeLessThan(at('assignment'));
    expect(at('assignment')).toBeLessThan(at('quick-replies'));
  });

  it('marks the active entry, and sections with unsaved changes', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
        <SettingsRail active={railSection('ads')} onSelect={() => {}} unsaved={new Set(['workspace'])} />
      </NextIntlClientProvider>,
    );
    const current = html.split('<button').find((button) => button.includes('aria-current="page"')) ?? '';
    expect(current).toContain('Settings.sections.integrations');
    expect(html).toContain('Settings.unsavedChanges');
  });
});

describe('redesign sections', () => {
  it('opens old links inside their new home and keeps every old tab value valid', () => {
    expect(railSection('whatsapp')).toBe('whatsapp');
    expect(railSection('instagram')).toBe('instagram');
    expect(railSection('payments')).toBe('payments');
    expect(railSection('connections')).toBe('integrations');
    expect(railSection('ads')).toBe('integrations');
    expect(railSection('api')).toBe('api');
    expect(railSection('deals')).toBe('workspace');
    expect(railSection('invoices')).toBe('plan');
    expect(railSection('billing-details')).toBe('plan');
    for (const tab of ['payments', 'connections', 'ads', 'deals', 'media', 'api', 'members', 'workspace', 'integrations', 'audit-log', 'inbox', 'assignment', 'shop-store'])
      expect(resolveSection(tab)).toBe(tab);
  });

  it('sends Fields & tags (and the old Tags and Custom fields tabs) to Contacts', () => {
    for (const tab of ['fields', 'tags', 'custom-fields']) expect(resolveSection(tab)).toBe('fields');
    expect(SECTION_META.fields.href).toBe('/contacts/tags');
    expect(isRailSection('fields')).toBe(false);
  });

  it('names Deals & currency Currency and Payments Payment providers', () => {
    expect(SECTION_META.deals.label).toBe('Currency');
    expect(SECTION_META.payments.label).toBe('Payment providers');
    expect(SECTION_META.media.group).toBe('workspace');
  });

  it('sends Templates to the one Campaigns screen instead of a Settings copy', () => {
    expect(SECTION_META.templates.href).toBe('/templates');
    expect(isRailSection('templates')).toBe(false);
  });

  it('sends a hidden audit log link to General, not to Channels', () => {
    expect(visibleSection('audit-log', new Set(['audit-log']))).toBe('workspace');
  });

  it('lists Roles under Team, and opens General for its link while custom roles are off', () => {
    expect(render()).toContain('Settings.sections.roles<');
    expect(render(new Set(['roles']))).not.toContain('Settings.sections.roles<');
    expect(visibleSection(resolveSection('roles'), new Set(['roles']))).toBe('workspace');
    expect(visibleSection(resolveSection('roles'), new Set())).toBe('roles');
  });

  it('sends a hidden AI behaviour or AI usage link to General', () => {
    for (const s of ['ai', 'ai-usage'] as const) expect(visibleSection(resolveSection(s), new Set([s]))).toBe('workspace');
  });

  it('sends a hidden invoices or billing details link to Plan & usage', () => {
    for (const s of ['invoices', 'billing-details'] as const) expect(visibleSection(s, new Set([s]))).toBe('plan');
  });
});

describe('website chat section (V1.2, WEBCHAT_ENABLED)', () => {
  it('is a Channels entry of its own, reachable at ?tab=webchat', () => {
    expect(SETTINGS_SECTIONS).toContain('webchat');
    expect(SECTION_META.webchat).toMatchObject({ group: 'channels' });
    expect(resolveSection('webchat')).toBe('webchat');
    expect(railSection('webchat')).toBe('webchat');
    expect(render(new Set(['webchat']))).not.toContain('Settings.sections.webchat');
  });

  it('is hidden unless the channel state carries webchat (switch off, or state not loaded)', () => {
    const today = { channels: {}, enabled: ['whatsapp'], chosen: false };
    expect(webchatHidden(null)).toBe(true);
    expect(webchatHidden(undefined)).toBe(true);
    expect(webchatHidden(today)).toBe(true);
    expect(webchatHidden({ ...today, webchat: { available: false, unavailableReason: 'plan' } })).toBe(false);
    expect(webchatHidden({ ...today, webchat: { available: true, unavailableReason: null } })).toBe(false);
    // An old ?tab=webchat link while hidden opens WhatsApp, the first channel.
    expect(visibleSection(resolveSection('webchat'), new Set(['webchat']))).toBe('whatsapp');
  });
});

describe('Messenger section (v2.3-f, MESSENGER_ENABLED)', () => {
  it('is a Channels entry of its own at ?tab=messenger, hidden unless the channel state carries messenger', () => {
    expect(SECTION_META.messenger).toMatchObject({ group: 'channels' });
    expect(resolveSection('messenger')).toBe('messenger');
    expect(railSection('messenger')).toBe('messenger');
    expect(render(new Set(['messenger']))).not.toContain('Settings.sections.messenger');
    for (const state of [null, undefined, { channels: {} }]) expect(messengerHidden(state)).toBe(true);
    expect(messengerHidden({ messenger: { available: false, unavailableReason: 'plan', inUse: false } })).toBe(false);
    expect(visibleSection('messenger', new Set(['messenger']))).toBe('whatsapp');
  });
});
