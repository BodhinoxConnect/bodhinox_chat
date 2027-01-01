import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CAMPAIGN_COUNTRIES, type AudienceLimits } from '@/lib/broadcasts/audience-limits-flag';
import { countryForPhone } from '@/lib/analytics/rate-card';
import en from '../../../messages/en.json';
import { AudienceLimitsFields, useAudienceLimitsText } from './audience-limits-fields';
import { prefillFromBroadcast } from './wizard-prefill';

const wrap = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Campaigns: en.Campaigns }}>{node}</NextIntlClientProvider>);
const draw = (value: AudienceLimits, available = true) => wrap(<AudienceLimitsFields value={value} available={available} onChange={() => {}} />);
function Text({ value }: { value: AudienceLimits }) { return <p>{useAudienceLimitsText()(value)}</p>; }

describe('opt-in and countries in the audience step (backlog 72)', () => {
  it('says who is left out, and names the chosen countries', () => {
    const html = draw({ countries: ['IN'] });
    expect(html).toContain('Only people who opted in');
    expect(html).toContain('people whose country is not known are left out');
    expect(html).toContain('aria-label="Remove India"');
    expect(html).not.toContain('not available');
  });
  it('names every country a shared calling code reaches, in the choice and in the review', () => {
    const html = draw({ countries: ['US', 'GB', 'KZ'] });
    expect(html).toContain('aria-label="Remove United States, Canada and other +1 countries"');
    expect(html).toContain('aria-label="Remove United Kingdom, Guernsey, Isle of Man, Jersey"');
    // +7 is told apart by its next digit.
    expect(html).toContain('aria-label="Remove Kazakhstan"');
    expect(wrap(<Text value={{ countries: ['US'] }} />)).toBe('<p> · United States, Canada and other +1 countries</p>');
  });
  it('with the switch off says so and only lets what is there be removed', () => {
    const html = draw({ countries: ['IN'] }, false);
    expect(html).toContain('not available right now');
    expect(html).toContain('Remove India');
    expect(html).not.toContain('Only people who opted in');
    expect(html).not.toContain('Add a country');
  });
  it('is named in the review', () => {
    expect(wrap(<Text value={{ onlyOptedIn: true, countries: ['IN', 'NP'] }} />)).toBe('<p> · Only people who opted in · India, Nepal</p>');
    expect(wrap(<Text value={{}} />)).toBe('<p></p>');
  });
  it('offers every country a number can be told to be of, with a code that leads back to it', () => {
    for (const [country, code] of CAMPAIGN_COUNTRIES) if (country !== 'KZ') expect(countryForPhone(code.padEnd(11, '0')), country).toBe(country);
    expect(CAMPAIGN_COUNTRIES.get('US')).toBe('1');
  });
  it('a copy takes only what it knows from the stored audience', () => {
    const copy = (audience_filter: Record<string, unknown>) => prefillFromBroadcast({ name: 'X', audience_filter }).audience;
    expect(copy({ type: 'all', onlyOptedIn: true, countries: ['IN', 'XX', 7] })).toEqual({ type: 'all', onlyOptedIn: true, countries: ['IN'] });
    expect(copy({ type: 'csv', onlyOptedIn: true })).toEqual({ type: 'all', onlyOptedIn: true });
    expect(copy({ type: 'all' })).toEqual({ type: 'all' });
  });
});
