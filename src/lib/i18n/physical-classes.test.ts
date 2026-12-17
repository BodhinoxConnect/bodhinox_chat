import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

import { MESSAGE, PHYSICAL_CLASS } from '../../../scripts/lint/physical-classes.mjs';

const physical = new RegExp(PHYSICAL_CLASS);

describe('the right-to-left lint rule', () => {
  it.each(['ml-2', '-mr-1', 'sm:pl-4', 'flex pr-8', 'left-0', 'right-2.5', 'left-[3px]', 'border-l', 'border-r-2', 'rounded-r-lg', 'rounded-bl-md',
    'text-left', 'hover:text-right', '-right-1', 'scroll-ml-2', 'float-left'])('reports %s', (value) => {
    expect(physical.test(value)).toBe(true);
  });

  it.each(['ms-2', 'start-0', 'left-1/2', 'sm:left-1/2 -translate-x-1/2', 'inset-x-0', 'border-ring', 'border-border', 'data-[side=left]:sm:max-w-sm',
    'rounded-lg', 'placeholder:text-muted', 'translate-x-0', 'text-start', 'left', 'preset'])('allows %s', (value) => {
    expect(physical.test(value)).toBe(false);
  });

  it('is on for the converted screens only', { timeout: 60_000 }, async () => {
    const eslint = new ESLint({ cwd: process.cwd() });
    const code = 'export const a = "flex ml-2 left-1/2";\nexport const b = (x: string) => `${x} pl-4`;\n';
    const reports = async (filePath: string) => (await eslint.lintText(code, { filePath }))[0].messages.filter((m) => m.message === MESSAGE).length;
    expect(await reports('src/components/ui/x.tsx')).toBe(2);
    expect(await reports('src/app/(dashboard)/contacts/page.tsx')).toBe(2);
    expect(await reports('src/app/(auth)/login/x.tsx')).toBe(2);
    expect(await reports('src/components/flows/x.tsx')).toBe(0);
  });
});
