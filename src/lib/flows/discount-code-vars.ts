/**
 * Backlog 341: run variables that "Create discount code" writes. `_code:<flow>:<step>:<position>` marks the code a step made
 * (nodes/actions.ts); the engine alone reads it, so it never leaves the server (query.ts strips it in SQL for the data API).
 */
export const DISCOUNT_CODE_MARK = '_code:';
export const discountCodeMark = (flowId: string, step: string, index: number) => `${DISCOUNT_CODE_MARK}${flowId}:${step}:${index}`;

const entries = (vars: unknown) => (vars && typeof vars === 'object' && !Array.isArray(vars) ? Object.entries(vars) : []);

/** The run's variables without those marks, for the browser. */
export const withoutCodeMarks = (vars: unknown): Record<string, unknown> =>
  Object.fromEntries(entries(vars).filter(([key]) => !key.startsWith(DISCOUNT_CODE_MARK)));

/** Also without every variable that holds one of the marked codes, whatever its name, for another company's server. */
export function withoutDiscountCodes(vars: unknown): Record<string, unknown> {
  const codes = entries(vars).flatMap(([key, value]) => (key.startsWith(DISCOUNT_CODE_MARK) && typeof value === 'string' && value ? [value] : []));
  return Object.fromEntries(Object.entries(withoutCodeMarks(vars)).filter(([, value]) => {
    const text = JSON.stringify(value) ?? '';
    return !codes.some((code) => text.includes(code));
  }));
}
