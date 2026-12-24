import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ pathname: '/automation', state: { enabled: false, hasRules: null as boolean | null, loading: false } }));
vi.mock('next/navigation', () => ({ usePathname: () => h.pathname }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/lib/billing/client', () => ({ usePlan: () => null, planAllows: () => true }));
vi.mock('@/hooks/use-rules-into-flows', async (original) => ({
  ...(await original<typeof import('@/hooks/use-rules-into-flows')>()),
  useRulesIntoFlows: () => h.state,
}));

// Rules and Sequences sit in the More menu: drawn open here.
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuTrigger: () => null,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuItem: ({ render, children }: { render: React.ReactElement; children: React.ReactNode }) => React.cloneElement(render, undefined, children),
}));

import { SectionTabs } from './section-tabs';

const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <SectionTabs placement="page" />
  </NextIntlClientProvider>,
);

describe('Automation tabs and Rules into Flows (V1 P3 row 10b)', () => {
  beforeEach(() => {
    h.pathname = '/automation';
    h.state = { enabled: false, hasRules: null, loading: false };
  });

  it('shows the Rules tab exactly as before while the switch is off', () => {
    expect(render()).toContain('href="/automation/rules"');
    h.state = { enabled: false, hasRules: false, loading: false };
    expect(render()).toContain('href="/automation/rules"');
  });

  it('hides the Rules tab for a workspace with no rules', () => {
    h.state = { enabled: true, hasRules: false, loading: false };
    const html = render();
    expect(html).not.toContain('href="/automation/rules"');
    expect(html).toContain('href="/automation/sequences"');
  });

  it('keeps the Rules tab for a workspace with rules, and while it is not known yet', () => {
    h.state = { enabled: true, hasRules: true, loading: false };
    expect(render()).toContain('href="/automation/rules"');
    h.state = { enabled: true, hasRules: null, loading: true };
    expect(render()).toContain('href="/automation/rules"');
  });

  it('touches no other section', () => {
    h.state = { enabled: true, hasRules: false, loading: false };
    h.pathname = '/contacts';
    expect(render()).toContain('href="/contacts/tags"');
  });
});
