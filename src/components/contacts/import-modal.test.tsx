// The import's "Add everyone to a list" field (v3.1-b).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import type { ListSummary } from '@/lib/audience/client';
import { ImportListField, listKey } from './import-modal';

const noop = () => {};
const field = (lists: ListSummary[] | null, choice = '') => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <ImportListField lists={lists} choice={choice} onChoice={noop} newName="" onNewName={noop} disabled={false} />
  </NextIntlClientProvider>);

describe('import into a list', () => {
  it('shows nothing and posts no listId while the audience tools are off', () => {
    expect(field(null)).toBe('');
    expect(JSON.stringify({ updateExisting: false, ...listKey(null) })).toBe('{"updateExisting":false}');
  });
  it('shows the select when on, and a name only for a new list', () => {
    expect(field([])).toContain('Contacts.redesign.importMap.addToList');
    expect(field([])).not.toContain('Contacts.redesign.importMap.newListName');
    expect(field([], 'new')).toContain('Contacts.redesign.importMap.newListName');
    expect(listKey({ id: 'l1' })).toEqual({ listId: 'l1' });
  });
});
