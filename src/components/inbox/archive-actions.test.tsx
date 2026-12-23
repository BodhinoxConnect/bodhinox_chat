// v3.0-a: Archive and Unarchive in the row menu and the bulk bar, only while the list reports features.archive.
import { NextIntlClientProvider } from 'next-intl';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/types';
import en from '../../../messages/en.json';
import { BulkBar, RowContextMenu } from './conversation-list';
import { leavesArchiveList } from './resolve-api';

const render = (node: ReactElement) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en as never}>{node}</NextIntlClientProvider>);
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString();
const chat = (over: Partial<Conversation>) => ({ id: 'c1', unread_count: 0, status: 'closed', resolved_at: at(1), ...over }) as Conversation;
const menu = (over: Partial<Conversation>, archiveOn = true) => render(
  <RowContextMenu x={0} y={0} conversation={chat(over)} pinned={false} archiveOn={archiveOn} onClose={() => undefined} onAction={() => undefined} />);
const bar = (archive: 'archive' | 'unarchive' | null) => render(
  <BulkBar count={1} busy={false} canSelectAll={false} total={1} members={[]} labels={[]} onSelectAll={() => undefined} onAction={() => undefined} archive={archive} />);

describe('row menu', () => {
  it('offers Archive on a resolved chat and Unarchive on an archived one', () => {
    expect(menu({})).toContain('>Archive<');
    expect(menu({ archived_at: at(2) })).toContain('>Unarchive<');
    // Archived, reopened and resolved again: a plain resolved chat.
    expect(menu({ archived_at: at(0) })).toContain('>Archive<');
    expect(menu({ status: 'open', archived_at: at(2) })).not.toMatch(/rchive</);
  });
  it('offers neither while the switch is off', () => {
    expect(menu({ archived_at: at(2) }, false)).not.toMatch(/rchive</);
  });
});

describe('bulk bar', () => {
  it('has one archive button, or none while the switch is off', () => {
    expect(bar('archive')).toContain('data-bulk-archive');
    expect(bar('unarchive')).toContain('data-bulk-unarchive');
    expect(bar('unarchive')).not.toContain('data-bulk-archive');
    expect(bar(null)).not.toMatch(/data-bulk-(un)?archive/);
  });
});

it('an archived chat leaves every view but Archived, and an unarchived one leaves only Archived', () => {
  expect([leavesArchiveList(true, null), leavesArchiveList(true, 'closed'), leavesArchiveList(false, 'archived')]).toEqual([true, true, true]);
  expect([leavesArchiveList(true, 'archived'), leavesArchiveList(false, 'closed')]).toEqual([false, false]);
});
