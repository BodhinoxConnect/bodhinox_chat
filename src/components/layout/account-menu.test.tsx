import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type ItemProps = { onClick?: () => void; children?: React.ReactNode; [key: string]: unknown };
const h = vi.hoisted(() => ({
  role: 'agent' as string | null,
  status: 'available' as 'available' | 'busy' | 'away',
  statusV2: false,
  onShift: true,
  setManualStatus: vi.fn(async () => true),
  items: [] as ItemProps[],
  setManualAway: vi.fn(async () => true),
}));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({
    profile: { full_name: 'Asha Rao', email: 'asha@example.com', avatar_url: null },
    account: { name: 'Acme Store' },
    accountRole: h.role,
    signOut: vi.fn(),
  }),
}));
vi.mock('@/lib/presence-manual', () => ({
  useManualStatus: () => h.status, useStatusV2Available: () => h.statusV2, useOnShift: () => h.onShift,
  setManualAway: h.setManualAway, setManualStatus: h.setManualStatus,
}));
vi.mock('@/components/workspaces/workspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], error: null, load: vi.fn() }),
  useWorkspaceSwitch: () => ({ switching: null, open: vi.fn() }),
}));
vi.mock('@/components/workspaces/workspace-switcher', () => ({ WorkspaceSwitcherSection: () => null }));
vi.mock('@/components/workspaces/create-workspace', () => ({ CreateWorkspaceDialog: () => null }));
// The menu renders inline so its content (closed in a real browser) can be read, and each item's props are kept.
vi.mock('@/components/ui/dropdown-menu', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    DropdownMenu: pass,
    DropdownMenuContent: pass,
    DropdownMenuGroup: pass,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger: ({ children, ...props }: ItemProps) => <button data-testid={props['data-testid'] as string}>{children}</button>,
    DropdownMenuItem: (props: ItemProps) => {
      h.items.push(props);
      return <div data-availability-option={props['data-availability-option'] as string}>{props.children}</div>;
    },
  };
});

import { AccountMenu } from './account-menu';

const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <AccountMenu />
  </NextIntlClientProvider>,
);
const option = (which: 'away' | 'busy' | 'available') => h.items.find((item) => item['data-availability-option'] === which)!;

beforeEach(() => {
  h.items = [];
  h.status = 'available';
  h.statusV2 = false;
  h.onShift = true;
  h.role = 'agent';
  h.setManualAway.mockClear();
});

describe('AccountMenu', () => {
  it('shows the workspace name and the member’s role chip inside the menu', () => {
    const html = render();
    expect(html).toContain('Acme Store');
    expect(html).toContain('Sidebar.roleAgent');
    h.items = [];
    h.role = 'owner';
    expect(render()).toContain('Sidebar.roleOwner');
    h.items = [];
    h.role = null;
    expect(render()).not.toMatch(/Sidebar\.role(Owner|Admin|Agent|Viewer)/);
  });

  it('puts a green dot on the avatar while available and an amber one while away, with the hint', () => {
    expect(render()).toContain('data-availability="available"');
    expect(render()).not.toContain('Sidebar.availability.awayHint');
    h.status = 'away';
    const html = render();
    expect(html).toContain('data-availability="away"');
    expect(html).toContain('Sidebar.availability.awayHint');
  });

  it('marks the current choice and saves the other one through the server switch', () => {
    render();
    expect(option('available')['aria-current']).toBe('true');
    expect(option('away')['aria-current']).toBeUndefined();
    option('away').onClick!();
    expect(h.setManualAway).toHaveBeenCalledWith(true);
    option('available').onClick!();
    expect(h.setManualAway).toHaveBeenLastCalledWith(false);
    // Without the status route there is no Busy, and nothing about shifts.
    h.onShift = false;
    h.items = [];
    expect(render()).not.toContain('Sidebar.availability.offShift');
    expect(option('busy')).toBeUndefined();
  });

  it('offers Busy and tells the end of a shift while the server has the status route (v3.0-d)', () => {
    h.statusV2 = true;
    h.status = 'busy';
    h.onShift = false;
    const html = render();
    expect(html).toContain('data-availability="busy"');
    expect(html).toContain('Sidebar.availability.busyHint');
    expect(html).toContain('Sidebar.availability.offShift');
    expect(option('busy')['aria-current']).toBe('true');
    option('away').onClick!();
    expect(h.setManualStatus).toHaveBeenCalledWith('away');
    expect(h.setManualAway).not.toHaveBeenCalled();
  });
});
