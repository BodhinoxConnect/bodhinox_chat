import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: null as null | { holding_message: string | null; default_language: string | null },
  fail: false,
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => {
    if (h.fail) throw Object.assign(new Error('connection refused'), { name: 'PrismaClientInitializationError' });
    return fn({ $queryRaw: async () => (h.row ? [h.row] : []) });
  },
}));

import { defaultHoldingMessage, holdingMessageDefaultFor, resolveHoldingMessage } from './holding-message';

const account = '11111111-1111-4111-8111-111111111111';
const PREVIOUS_CONSTANT = "Sorry, I couldn't answer that just now. I've passed your message to our team and they'll reply here shortly.";

beforeEach(() => { h.row = null; h.fail = false; vi.unstubAllEnvs(); });
afterEach(() => vi.restoreAllMocks());

describe('resolveHoldingMessage', () => {
  it('uses the workspace message when one is saved', async () => {
    h.row = { holding_message: '  Back soon!  ', default_language: 'es' };
    expect(await resolveHoldingMessage(account)).toBe('Back soon!');
  });

  it('falls back to the standard message in the workspace language', async () => {
    for (const lang of ['en', 'es', 'ko', 'pt'] as const) {
      h.row = { holding_message: null, default_language: lang };
      expect(await resolveHoldingMessage(account)).toBe(defaultHoldingMessage(lang));
    }
    expect(defaultHoldingMessage('es')).toContain('equipo');
    expect(defaultHoldingMessage('pt')).toContain('equipe');
  });

  it('uses the deployment language for an unknown or missing workspace language', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'pt');
    h.row = { holding_message: null, default_language: 'fr' };
    expect(await resolveHoldingMessage(account)).toBe(defaultHoldingMessage('pt'));
    h.row = null;
    expect(await resolveHoldingMessage(account)).toBe(defaultHoldingMessage('pt'));
  });

  it('never throws: a failed read returns the standard message and logs no text', async () => {
    h.fail = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await resolveHoldingMessage(account)).toBe(defaultHoldingMessage('en'));
    expect(log).toHaveBeenCalledWith('[ai] holding message read failed', { error: 'PrismaClientInitializationError' });
  });

  it('keeps the English standard text identical to the previous constant', () => {
    expect(defaultHoldingMessage('en')).toBe(PREVIOUS_CONSTANT);
  });
});

describe('holdingMessageDefaultFor', () => {
  it('reads the workspace language inside the caller transaction', async () => {
    const tx = { $queryRaw: vi.fn(async () => [{ default_language: 'ko' }]) };
    expect(await holdingMessageDefaultFor(tx as never, account)).toBe(defaultHoldingMessage('ko'));
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
