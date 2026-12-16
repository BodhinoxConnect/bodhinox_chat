// The workspace switcher's row model and channel line, the menu section's rows, and the shared
// "Create workspace" form (Settings card and dialog render the same fields).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));
// The real menu renders its popup in a portal (nothing in static markup): plain elements stand in.
vi.mock('@/components/ui/dropdown-menu', () => {
  type P = { children?: React.ReactNode; render?: React.ReactElement<{ children?: React.ReactNode }> };
  const item = ({ children, render }: P) => (render ? React.cloneElement(render, {}, children) : <div role="menuitem">{children}</div>);
  return {
    DropdownMenuGroup: ({ children }: P) => <div role="group">{children}</div>,
    DropdownMenuLabel: ({ children }: P) => <div>{children}</div>,
    DropdownMenuItem: item,
    DropdownMenuSeparator: () => <hr />,
  };
});

import messages from '@app-messages';
import { CreateWorkspaceCard } from '@/components/settings/privacy/account-cards';
import { createWorkspaceBody, CreateWorkspaceFields, useCreateWorkspace } from './create-workspace';
import { useChannelLine, WorkspaceSwitcherSection } from './workspace-switcher';
import { channelSummary, SWITCHER_MAX, switcherRows, type WorkspaceItem } from './workspaces';

const ws = (n: number, over: Partial<WorkspaceItem> = {}): WorkspaceItem => ({
  accountId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, name: `Shop ${n}`, slug: null, role: 'owner',
  current: false, isDemo: false, whatsappNumbers: 0, instagramAccounts: 0, channels: { whatsapp: [], instagram: [] }, ...over,
});

const withIntl = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);

describe('switcherRows', () => {
  it('no other workspace: only the current one, no list', () => {
    const current = ws(1, { current: true });
    expect(switcherRows([current])).toEqual({ current, others: [], more: 0 });
    expect(switcherRows([])).toEqual({ current: null, others: [], more: 0 });
  });

  it('one other workspace: listed', () => {
    const rows = switcherRows([ws(1, { current: true }), ws(2)]);
    expect(rows.others.map((w) => w.name)).toEqual(['Shop 2']);
    expect(rows.more).toBe(0);
  });

  it('seven others: the first six, then one more behind "All workspaces"', () => {
    const others = Array.from({ length: 7 }, (_, i) => ws(i + 2));
    const rows = switcherRows([ws(1, { current: true }), ...others]);
    expect(SWITCHER_MAX).toBe(6);
    expect(rows.others).toEqual(others.slice(0, 6));
    expect(rows.more).toBe(1);
    expect(rows.current?.name).toBe('Shop 1');
  });
});

describe('channel line', () => {
  it('names both channels and counts what is not named', () => {
    const w = ws(1, { whatsappNumbers: 4, instagramAccounts: 1, channels: { whatsapp: ['Sales', 'Support'], instagram: ['@shop'] } });
    expect(channelSummary(w)).toEqual({ names: ['Sales', 'Support', '@shop'], extra: 2 });
  });

  it('reads "+N more", the counts when nothing is named, and "No channels yet"', () => {
    function Probe({ items }: { items: WorkspaceItem[] }) {
      const line = useChannelLine();
      return <>{items.map((w, i) => <p key={i}>{line(w)}</p>)}</>;
    }
    const html = withIntl(<Probe items={[
      ws(1, { whatsappNumbers: 2, channels: { whatsapp: ['Sales'], instagram: [] } }),
      ws(2, { whatsappNumbers: 2, instagramAccounts: 1 }),
      ws(3),
    ]} />);
    expect(html).toBe('<p>Sales · +1 more</p><p>2 WhatsApp numbers · 1 Instagram account</p><p>No channels yet</p>');
  });
});

describe('WorkspaceSwitcherSection', () => {
  const render = (workspaces: WorkspaceItem[] | null, error = false) =>
    withIntl(<WorkspaceSwitcherSection workspaces={workspaces} error={error} switching={false} onSwitch={() => {}} onCreate={() => {}} />);

  it('with one workspace: no switch list, but "All workspaces" and "Create workspace"', () => {
    const html = render([ws(1, { current: true })]);
    expect(html).not.toContain('Switch workspace');
    expect(html).toContain('All workspaces');
    expect(html).toContain('href="/workspaces"');
    expect(html).toContain('Create workspace');
  });

  it('lists the other workspaces with their channels, never the current one', () => {
    const html = render([ws(1, { current: true }), ws(2, { instagramAccounts: 1, channels: { whatsapp: [], instagram: ['@two'] } })]);
    expect(html).toContain('Switch workspace');
    expect(html).toContain('Shop 2');
    expect(html).toContain('@two');
    expect(html).not.toContain('Shop 1');
  });

  it('says when the list is loading or failed', () => {
    expect(render(null)).toContain('Loading workspaces');
    expect(render(null, true)).toContain('Your workspaces could not be loaded.');
  });
});

describe('the shared create form', () => {
  it('sends the name as typed and the link name only when given, trimmed and lower case', () => {
    expect(createWorkspaceBody('  Acme ', '')).toEqual({ name: '  Acme ' });
    expect(createWorkspaceBody('Acme', '   ')).toEqual({ name: 'Acme' });
    expect(createWorkspaceBody('Acme', ' Acme-Shop ')).toEqual({ name: 'Acme', slug: 'acme-shop' });
  });

  it('renders the same name and link-name fields in the Settings card and the dialog', () => {
    function Dialog() {
      const form = useCreateWorkspace();
      return <CreateWorkspaceFields form={form} idPrefix="create-workspace-dialog" />;
    }
    const card = withIntl(<CreateWorkspaceCard />);
    const dialog = withIntl(<Dialog />);
    for (const html of [card, dialog]) {
      expect(html).toContain('Workspace name');
      expect(html).toContain('Link name (optional)');
      expect(html).toContain('maxLength="100"');
      expect(html).toContain('maxLength="32"');
    }
    // The card keeps its ids and title; its submit waits for a name.
    expect(card).toContain('id="create-workspace-name"');
    expect(card).toContain('id="create-workspace-slug"');
    expect(card).toContain('Create another workspace');
    expect(card).toMatch(/<button[^>]*disabled=""[^>]*>Create workspace<\/button>/);
    expect(dialog).toContain('id="create-workspace-dialog-name"');
  });
});
