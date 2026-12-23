// Contacts > Lists cards: viewers get no actions menu; agents and admins do.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { ListCard } from './lists-tab';

const list = { id: '6f1c1c62-4a52-4a6e-9f0b-0d7f2a1d2c3e', name: 'Diwali buyers', member_count: 1234 };
const noop = () => {};

const card = (canEdit: boolean, canExport: boolean, freeze_state: 'pending' | 'failed' | null = null) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <ListCard list={{ ...list, freeze_state }} canEdit={canEdit} canExport={canExport} onView={noop} onExport={noop} onDelete={noop} />
    </NextIntlClientProvider>
  );

describe('list card', () => {
  it('shows the name, the size and View to everyone', () => {
    const html = card(false, false);
    expect(html).toContain('Diwali buyers');
    expect(html).toContain('1,234');
    expect(html).toContain('Contacts.redesign.segmentsTab.view');
  });

  it('has no actions menu for a viewer', () => {
    expect(card(false, false)).not.toContain('Contacts.redesign.segmentsTab.actionsFor');
  });

  it('has the actions menu for an agent (delete) and an admin (export)', () => {
    expect(card(true, false)).toContain('Contacts.redesign.segmentsTab.actionsFor');
    expect(card(false, true)).toContain('Contacts.redesign.segmentsTab.actionsFor');
  });

  it('says a frozen segment is still being copied, or could not be, instead of a count and View (v3.1-b)', () => {
    for (const [state, text] of [['pending', 'copying'], ['failed', 'copyFailed']] as const) {
      const html = card(true, true, state);
      expect(html).toContain(`Contacts.redesign.listsTab.${text}`);
      expect(html).not.toContain('1,234');
      expect(html).not.toContain('Contacts.redesign.segmentsTab.view');
      // Delete stays for an agent; there is nothing to export, so an exporter alone has no menu.
      expect(html).toContain('Contacts.redesign.segmentsTab.actionsFor');
      expect(card(false, true, state)).not.toContain('Contacts.redesign.segmentsTab.actionsFor');
    }
  });
});
