import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RELATED_SETTINGS, SETTINGS_INDEX, relatedSettings, searchSettings } from './settings-index';
import { SECTION_META, SETTINGS_SECTIONS } from '@/components/settings/settings-sections';
import { AGENT_TABS } from '@/components/agents/agent-tabs';
import { APPOINTMENT_SCREEN_TABS } from '@/components/appointments/shared';

/** Every page route under src/app, route groups removed (/settings, /commerce/settings, ...). */
function appRoutes(): Set<string> {
  const root = join(process.cwd(), 'src', 'app');
  const routes = new Set<string>();
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    const parts = file.split(sep);
    if (parts.at(-1) !== 'page.tsx') continue;
    const segments = parts.slice(0, -1).filter((part) => !/^\(.*\)$/.test(part));
    routes.add(`/${segments.join('/')}`);
  }
  return routes;
}

const ids = (list: { id: string }[]) => list.map((e) => e.id);

describe('settings index', () => {
  it('has one entry per settings section, unique ids, and links into Settings or the AI page', () => {
    const all = SETTINGS_INDEX.map((e) => e.id);
    expect(new Set(all).size).toBe(all.length);
    for (const section of [...SETTINGS_SECTIONS, 'needs-review']) expect(all).toContain(section);
  });

  it('links every entry to a page that exists in src/app, with a tab that page knows', () => {
    const routes = appRoutes();
    expect(routes).toContain('/settings');
    const tabs: Record<string, readonly string[]> = {
      '/settings': [...SETTINGS_SECTIONS, 'needs-review'],
      '/agents': AGENT_TABS,
      '/appointments': APPOINTMENT_SCREEN_TABS,
    };
    for (const entry of SETTINGS_INDEX) {
      const url = new URL(entry.href, 'https://app.test');
      expect(routes, `${entry.id} -> ${entry.href}`).toContain(url.pathname);
      const tab = url.searchParams.get('tab');
      if (tab) expect(tabs[url.pathname], `${entry.id} -> ${entry.href}`).toContain(tab);
    }
  });

  it('sends a section that moved to its own page (Templates) straight there', () => {
    for (const entry of SETTINGS_INDEX) {
      const moved = entry.kind === 'section' && entry.section && entry.section in SECTION_META
        ? SECTION_META[entry.section as keyof typeof SECTION_META].href : undefined;
      if (moved) expect(entry.href).toBe(moved);
    }
    expect(SETTINGS_INDEX.find((e) => e.id === 'templates')?.href).toBe('/templates');
  });

  it('scrolls only to anchors the settings page renders', () => {
    // The page, and the panels that hold anchored cards (Inbox's two pages, the away message, the keywords).
    const files = [
      ['src', 'app', '(dashboard)', 'settings', 'page.tsx'],
      ['src', 'components', 'settings', 'inbox-settings.tsx'],
      ['src', 'components', 'settings', 'inbox', 'working-hours-card.tsx'],
      ['src', 'components', 'settings', 'inbox', 'inbox-rules-card.tsx'],
      ['src', 'components', 'settings', 'inbox', 'close-reasons-card.tsx'],
      ['src', 'components', 'settings', 'inbox', 'quiet-messages-card.tsx'],
      ['src', 'components', 'settings', 'inbox', 'agent-name-card.tsx'],
      ['src', 'components', 'settings', 'inbox', 'wait-reply-card.tsx'],
      ['src', 'components', 'settings', 'customer-name-group.tsx'],
      ['src', 'components', 'settings', 'consent-keywords-card.tsx'],
      ['src', 'components', 'settings', 'consent-policy-section.tsx'],
      ['src', 'components', 'settings', 'send-guard-card.tsx'],
    ];
    const source = files.map((parts) => readFileSync(join(process.cwd(), ...parts), 'utf8')).join('\n');
    for (const entry of SETTINGS_INDEX) if (entry.anchor) expect(source, entry.anchor).toContain(`id="${entry.anchor}"`);
  });

  it('opens the chat-assignment cards on Chat assignment, and hours on Working hours', () => {
    const byId = new Map(SETTINGS_INDEX.map((e) => [e.id, e]));
    for (const id of ['routing', 'automation-pause', 'assignment-mode', 'visibility']) expect(byId.get(id)?.section, id).toBe('assignment');
    for (const id of ['away-message', 'reply-target', 'wait-reply']) expect(byId.get(id)?.section, id).toBe('inbox');
    expect(byId.has('appearance')).toBe(false);
    expect(byId.has('channels')).toBe(false);
  });

  it('gives every settings screen shown on the page its Related links', () => {
    const shown = [...SETTINGS_SECTIONS.filter((s) => !SECTION_META[s].href), 'needs-review'] as const;
    for (const section of shown) expect(relatedSettings(section).length, section).toBeGreaterThan(0);
  });

  it('lists admin screens only for the roles that may open them', () => {
    const byId = new Map(SETTINGS_INDEX.map((e) => [e.id, e]));
    for (const id of ['ai', 'ai-knowledge', 'ai-usage']) expect(byId.get(id)?.requires).toBe('edit-settings');
    // Every member may read AI setup and AI channels.
    for (const id of ['ai-setup', 'ai-channels']) expect(byId.get(id)?.requires, id).toBeUndefined();
    for (const id of ['audit-log', 'needs-review', 'invoices', 'billing-details']) expect(byId.get(id)?.requires).toBe('manage-members');
  });

  it('has an on-screen title for every entry in every language', async () => {
    for (const locale of ['en', 'es', 'ko', 'pt']) {
      const messages = JSON.parse(readFileSync(join(process.cwd(), 'messages', `${locale}.json`), 'utf8'));
      for (const entry of SETTINGS_INDEX) expect(messages.SettingsSearch.entries[entry.id], `${locale}: ${entry.id}`).toBeTruthy();
    }
  });

  it('points every related link at a real entry', () => {
    const all = new Set(SETTINGS_INDEX.map((e) => e.id));
    for (const list of Object.values(RELATED_SETTINGS)) for (const id of list ?? []) expect(all).toContain(id);
    expect(ids(relatedSettings('inbox')).slice(0, 3)).toEqual(['away-message', 'reply-target', 'assignment']);
    expect(ids(relatedSettings('assignment'))).toEqual(['routing', 'assignment-mode', 'visibility', 'automation-pause']);
    expect(ids(relatedSettings('whatsapp'))).toEqual(expect.arrayContaining(['templates', 'whatsapp-numbers']));
    expect(ids(relatedSettings('ai'))).toEqual(expect.arrayContaining(['ai-knowledge', 'ai-usage']));
    expect(ids(relatedSettings('needs-review'))).toEqual(['audit-log', 'inbox']);
  });

  it('drops related links the viewer cannot open', () => {
    expect(ids(relatedSettings('members', (e) => e.id !== 'audit-log'))).not.toContain('audit-log');
  });
});

describe('searchSettings', () => {
  it('finds a section by its name, title matches first', () => {
    // Inbox rules is listed only while the server offers it (A04); the page leaves it out otherwise.
    expect(ids(searchSettings('inbox', { entries: SETTINGS_INDEX.filter((e) => e.id !== 'inbox-rules') }))[0]).toBe('inbox');
    expect(ids(searchSettings('inbox'))).toEqual(expect.arrayContaining(['inbox-rules', 'inbox']));
    expect(ids(searchSettings('templ'))[0]).toBe('templates');
  });

  it('finds individual settings by keyword', () => {
    expect(ids(searchSettings('out of office'))).toContain('away-message');
    expect(ids(searchSettings('2fa'))).toContain('two-factor');
    expect(ids(searchSettings('accent color'))).toEqual(['accent-color']);
    expect(searchSettings('working hours')[0]).toMatchObject({ id: 'inbox', href: '/settings?tab=inbox' });
    expect(searchSettings('chat assignment')[0]).toMatchObject({ id: 'assignment', href: '/settings?tab=assignment' });
  });

  it('needs every word to match, ignores case and accents, and is empty for blank or unknown text', () => {
    expect(ids(searchSettings('API KEY'))).toContain('api');
    expect(searchSettings('   ')).toEqual([]);
    expect(searchSettings('zzzz nothing')).toEqual([]);
    expect(ids(searchSettings('Idioma', { label: (e) => (e.id === 'language' ? 'Idioma' : e.title) }))).toEqual(['language']);
    expect(ids(searchSettings('idiomá', { label: (e) => (e.id === 'language' ? 'Idioma' : e.title) }))).toEqual(['language']);
  });

  it('caps the results', () => {
    expect(searchSettings('a', { limit: 3 })).toHaveLength(3);
  });
});
