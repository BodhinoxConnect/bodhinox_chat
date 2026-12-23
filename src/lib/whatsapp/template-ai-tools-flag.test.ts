import { describe, expect, it } from 'vitest';
import { templateAiToolsEnabled } from './template-ai-tools-flag';

describe('templateAiToolsEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(templateAiToolsEnabled({ TEMPLATE_AI_TOOLS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'true ']) {
      expect(templateAiToolsEnabled({ TEMPLATE_AI_TOOLS_ENABLED: value })).toBe(false);
    }
  });
});
