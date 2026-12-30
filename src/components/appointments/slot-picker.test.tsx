import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { SlotPicker, type SlotPickerProps } from './slot-picker';

const slot = (startAt: string) => ({ startAt, endAt: startAt, localDate: '2027-11-07', hhmm: '01:30', staffIds: [], remaining: 1 });
const html = (props: Partial<SlotPickerProps>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <SlotPicker dates={['2027-11-07', '2027-11-08']} selectedDate="2027-11-07" onDateChange={() => {}} onSelect={() => {}} timeZone="America/New_York"
      slots={[slot('2027-11-07T05:30:00Z'), slot('2027-11-07T06:30:00Z')]} {...props} />
  </NextIntlClientProvider>);

describe('SlotPicker', () => {
  it('names the zone at each time only when asked, on a day where it changes', () => {
    expect(html({})).toContain('Times in EDT');
    expect(html({})).not.toContain('EST');
    const own = html({ zonePerTime: true });
    expect(own).toContain('Times in EDT, EST');
    expect(own.match(/<span class="text-\[10px\]">E[DS]T<\/span>/g)).toEqual(['<span class="text-[10px]">EDT</span>', '<span class="text-[10px]">EST</span>']);
    expect(html({ zonePerTime: true, slots: [slot('2027-11-07T05:30:00Z')] })).not.toContain('text-[10px]');
  });

  it('marks a full day for the team and still offers its times', () => {
    const full = html({ fullDays: [{ date: '2027-11-07', booked: 12, limit: 12 }] });
    expect(full).toContain('Sun, Nov 7 · Full');
    expect(full).toContain('Day is full (12 of 12).');
    expect(full).toContain('aria-label="Choose a time"');
    expect(html({ fullDays: [{ date: '2027-11-08', booked: 3, limit: 3 }] })).not.toContain('Day is full');
    expect(html({})).not.toContain('Full');
  });
});
