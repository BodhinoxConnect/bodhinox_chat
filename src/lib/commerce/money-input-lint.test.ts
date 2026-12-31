// No screen reads or fills an amount field by hand: every one goes through src/lib/format/money-input.ts, so
// "500,00" is never read as 50,000. The server's machine readers (src/lib, src/app/api) are not screens.
// src/app/(platform) is the operator console: outside the workspace's region, and Number() refuses any comma.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/** Files that may match a rule below, with their exact hits, and why none turns typed text into minor units. */
const ALLOW: Record<string, { reason: string; expect: string[] }> = {
  'src/components/commerce/payments/create-payment-link-dialog.tsx': { reason: 'parseMoney reads the machine-built initialAmount prop only; minorToDecimalString builds the API amount from the sum of the item lines', expect: ["imports parseMoney", "imports minorToDecimalString"] },
  'src/components/commerce/orders/order-actions.ts': { reason: 'minorToDecimalString builds the API amount from stored minor units', expect: ["imports minorToDecimalString"] },
  'src/components/commerce/payments/payments-list.tsx': { reason: 'minorToDecimalString builds the API amount from stored minor units', expect: ["imports minorToDecimalString"] },
  'src/components/commerce/insights/insights-panel.tsx': { reason: 'minorToDecimalString writes stored minor units into the CSV export', expect: ["imports minorToDecimalString"] },
  'src/components/settings/rate-card-editor.tsx': { reason: 'a rate with fractions of a minor unit; Number() refuses any comma', expect: [
    "const value = price === null ? null : Number(price);",
    "if (!/^[A-Z]{2}$/.test(countryCode) || !/^[A-Z]{3}$/.test(currency) || draft.price.trim() === '' || !(Number(draft.price",
    "edit({ category, countryCode, currency, priceMinor: Number(draft.price) }, draft.price.trim());",
  ] },
  'src/components/settings/billing/usage-alerts-card.tsx': { reason: 'a major-unit alert level; Number() refuses any comma', expect: [
    "spend_alert_amount: draft.amount.trim() === '' ? null : Number(draft.amount),",
    "{currency ? t('spendSoFar', { amount: formatMajor(Math.round(view.spend.month_to_date * 100) / 100, currency, { locale }",
  ] },
  'src/components/commerce/catalogue-admin/inventory-panel.tsx': { reason: 'a stock quantity, not money', expect: ["const quantity = Number(amount);"] },
  'src/components/commerce/settings/price-rules-panel.tsx': { reason: 'loyalty points, not money (store credit uses parseMoneyInput)', expect: [String.raw`const magnitude = ledger === "credit" ? minor(amount.trim().replace(/^[-+]/, ""), currency) : /^[-+]?\d{1,9}$/.test(amou`] },
  'src/components/commerce/catalogue-admin/product-options.tsx': { reason: 'a margin percentage, from minor units', expect: ["? t(\"margin\", { amount: formatMoney(price - cost, currency, { locale }), percent: Math.round(((price - cost) / price) * "] },
  'src/components/shop-public/product-list.tsx': { reason: 'whole-number price filter from the page address', expect: ["const here: ListPicks = { ...picks, min: price?.min ? Number(price.min) : null, max: price?.max ? Number(price.max) : nu"] },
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
  source.split('\n').forEach((line) => {
    if (NUMBER_CALL.test(line) || (ROUNDED.test(line) && MONEY_WORD.test(line))) found.push(line.trim().slice(0, 120));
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
  const bad = files.filter((path) => !Object.hasOwn(ALLOW, path)).flatMap((path) => problems(readFileSync(path, 'utf8')).map((p) => `${path}: ${p}`));
  expect(bad).toEqual([]);
});

it.each(Object.entries(ALLOW))('the exception for %s covers exactly its known lines', (path, { expect: known }) => {
  expect(files).toContain(path);
  expect(problems(readFileSync(path, 'utf8'))).toEqual(known);
});
