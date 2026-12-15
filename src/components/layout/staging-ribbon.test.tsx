import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { StagingRibbon } from './staging-ribbon';

describe('StagingRibbon', () => {
  it('renders the translated label as a non-interactive status', async () => {
    const html = renderToStaticMarkup(await StagingRibbon());
    expect(html).toContain('Staging.ribbon');
    expect(html).toContain('Staging.hint');
    expect(html).toContain('role="status"');
    expect(html).toContain('pointer-events-none');
  });
});
