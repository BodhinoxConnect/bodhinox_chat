// Contacts > Lists rows: everyone can open a list's people; viewers get no actions menu, agents and admins do.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { ListRow } from './lists-tab';

const list = { id: '6f1c1c62-4a52-4a6e-9f0b-0d7f2a1d2c3e', name: 'Diwali buyers', member_count: 1234 };
const noop = () => {};

const row = (canEdit: boolean, canExport: boolean) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <ul>
        <ListRow list={list} canEdit={canEdit} canExport={canExport} onView={noop} onExport={noop} onDelete={noop} />
      </ul>
    </NextIntlClientProvider>
  );

describe('list row', () => {
  it('shows the name and the size, and links everyone to the people in it', () => {
    const html = row(false, false);
    expect(html).toContain('Diwali buyers');
    expect(html).toContain('1,234');
    expect(html).toContain(`href="/contacts?list=${list.id}"`);
    expect(html).toContain('Contacts.redesign.segmentsTab.view');
  });

  it('has no actions menu for a viewer', () => {
    expect(row(false, false)).not.toContain('Contacts.redesign.segmentsTab.actionsFor');
  });

  it('has the actions menu for an agent (delete) and an admin (export)', () => {
    expect(row(true, false)).toContain('Contacts.redesign.segmentsTab.actionsFor');
    expect(row(false, true)).toContain('Contacts.redesign.segmentsTab.actionsFor');
  });
});
