import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { csvText } from './csv-cell';

describe('csvText', () => {
  it('writes a formula as text, keeps phone numbers, names and quotes', () => {
    expect(csvText([['name', 'phone'], ['=HYPERLINK("https://example.com")', '+15550100'], ['Ana "A", B', null]]))
      .toBe('"name","phone"\n"\'=HYPERLINK(""https://example.com"")","+15550100"\n"Ana ""A"", B",""');
  });

  it.each(['+1+cmd', '-2+3', '@SUM(A1)', '\t=1'])('guards %j', (value) => {
    expect(csvText([[value]])).toBe(`"'${value}"`);
  });

  it('the download on the campaign page uses it', () => {
    const page = readFileSync('src/app/(dashboard)/broadcasts/[id]/page.tsx', 'utf8');
    expect(page).toContain('csvText([header, ...rows])');
  });
});
