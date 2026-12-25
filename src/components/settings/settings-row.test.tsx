import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings-row';

const LONG = 'A sentence-long explanation of what this setting does and when a team would want to change it.';
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>{node}</NextIntlClientProvider>);

describe('settings helper text', () => {
  it('folds a long row hint behind an info button and keeps a short one under the label', () => {
    const long = render(<SettingsRow label="Limit" hint={LONG}><input /></SettingsRow>);
    expect(long).toMatch(new RegExp(`<button[^>]*data-slot="info-hint"[^>]*>.*<span class="sr-only">${LONG}</span>`));
    expect(long).not.toContain('mt-0.5 block text-xs');
    const short = render(<SettingsRow label="Limit" hint="Per day"><input /></SettingsRow>);
    expect(short).not.toContain('data-slot="info-hint"');
    expect(short).toContain('>Per day</span>');
  });

  it('folds a long switch-row description behind an info button and keeps a short one under the title', () => {
    const long = render(<SettingsSwitchRow title="Auto-resolve" description={LONG} control={<input type="checkbox" />} />);
    expect(long).toMatch(new RegExp(`<button[^>]*data-slot="info-hint"[^>]*>.*<span class="sr-only">${LONG}</span>`));
    expect(long).not.toContain('mt-0.5 text-xs text-muted-foreground');
    const short = render(<SettingsSwitchRow title="Auto-resolve" description="After 24 hours" control={<input type="checkbox" />} />);
    expect(short).not.toContain('data-slot="info-hint"');
    expect(short).toContain('>After 24 hours</div>');
  });

  it('folds a long group note beside the title, and leaves it under an untitled group', () => {
    const titled = render(<SettingsGroup title="Limits" footer={LONG}><div /></SettingsGroup>);
    expect(titled).toContain('data-slot="info-hint"');
    // The title stays its own element beside the info button (e2e finds group titles by exact text).
    expect(titled).toMatch(/<span[^>]*>Limits<\/span><button[^>]*data-slot="info-hint"/);
    expect(titled).not.toContain('data-slot="grouped-list-footer"');
    const untitled = render(<SettingsGroup footer={LONG}><div /></SettingsGroup>);
    expect(untitled).toContain('data-slot="grouped-list-footer"');
  });
});
