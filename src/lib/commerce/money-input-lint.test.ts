// No screen reads or fills an amount field by hand: every one goes through src/lib/format/money-input.ts, so
// "500,00" is never read as 50,000. The server's machine readers (src/lib, src/app/api) are not screens.
// src/app/(platform) is the operator console: outside the workspace's region, and Number() refuses any comma.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/** Files that may match a rule below, and why none of them turns typed text into minor units. */
const ALLOW: Record<string, string> = {
  'src/components/commerce/payments/create-payment-link-dialog.tsx': 'parseMoney reads the machine-built initialAmount prop only',
  'src/components/commerce/orders/order-actions.ts': 'minorToDecimalString builds the API amount from stored minor units',
  'src/components/commerce/payments/payments-list.tsx': 'minorToDecimalString builds the API amount from stored minor units',
  'src/components/ads/rules-panel.tsx': 'major units sent to a Meta rule; Number() refuses any comma',
  'src/components/settings/rate-card-editor.tsx': 'a rate with fractions of a minor unit; Number() refuses any comma',
  'src/components/settings/billing/usage-alerts-card.tsx': 'a major-unit alert level; Number() refuses any comma',
  'src/components/commerce/catalogue-admin/inventory-panel.tsx': 'a stock quantity, not money',
  'src/components/commerce/settings/price-rules-panel.tsx': 'loyalty points, not money (store credit uses parseMoneyInput)',
  'src/components/shop-public/product-card.tsx': 'the percent saved, from stored minor units',
};

const NAME = String.raw`[\w.$\[\]'"?!]*`;
const NUMBER_CALL = new RegExp(String.raw`(?<!format\.)\b(?:parseFloat|Number)\(\s*${NAME}(?:amount|price|budget|fee|cost|refund|reward|spend|rupees)${NAME}\s*\)`, 'i');
const ROUNDED = /Math\.round\(.*\*\s*(?:100\b|10\s*\*\*)/;
const MONEY_WORD = /amount|price|budget|fee|cost|refund|reward|spend|minor/i;
const MONEY_IMPORT = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@\/lib\/commerce\/money['"]/g;

function problems(source: string): string[] {
  const found: string[] = [];
  for (const [, names] of source.matchAll(MONEY_IMPORT)) {
    for (const name of ['parseMoney', 'parseTypedMoney', 'typedMoneyText', 'parseAmountField', 'minorToDecimalString'])
      if (new RegExp(`\\b${name}\\b`).test(names)) found.push(`imports ${name}`);
  }
  source.split('\n').forEach((line, i) => {
    if (NUMBER_CALL.test(line) || (ROUNDED.test(line) && MONEY_WORD.test(line))) found.push(`line ${i + 1}: ${line.trim().slice(0, 120)}`);
  });
  return found;
}

const files = ['src/components', 'src/app'].flatMap((root) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) => join(root, path).replaceAll('\\', '/')))
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.startsWith('src/app/api/') && !path.startsWith('src/app/(platform)/'));

it('catches the ways a screen could read money by hand', () => {
  expect(problems(`import { MoneyError, parseMoney } from "@/lib/commerce/money";`)).toEqual(['imports parseMoney']);
  expect(problems(`import {\n  minorToDecimalString,\n} from '@/lib/commerce/money';`)).toEqual(['imports minorToDecimalString']);
  for (const line of ['const x = Number(draft.price);', 'parseFloat(refundAmount)', 'const priceMinor = Math.round(Number(x) * 100);', 'minor = Math.round(v * 10 ** digits)'])
    expect(problems(line), line).toHaveLength(1);
  for (const line of ["import { isCurrencyCode, MoneyError } from '@/lib/commerce/money';", 'format.number(budget.used)', 'Number(quantity)', 'Math.round(ratio * 100)'])
    expect(problems(line), line).toEqual([]);
});

it('no screen parses or prefills money outside money-input.ts', () => {
  expect(files.length).toBeGreaterThan(500);
  const bad = files.filter((path) => !(path in ALLOW)).flatMap((path) => problems(readFileSync(path, 'utf8')).map((p) => `${path}: ${p}`));
  expect(bad).toEqual([]);
});

it('has no stale exception', () => {
  expect(Object.keys(ALLOW).filter((path) => !files.includes(path) || problems(readFileSync(path, 'utf8')).length === 0)).toEqual([]);
});
