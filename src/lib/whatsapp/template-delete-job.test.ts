import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The delete job's own decisions, with Meta, the number lookup and the database faked. The statements run on PostgreSQL in
// template-organise.integration.test.ts.
const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null, blocking: 0, numbers: 1, statements: [] as { text: string; values: unknown[] }[],
  remove: vi.fn(), number: vi.fn(), decrypt: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, run: (tx: unknown) => unknown) => run({
    $queryRaw: async (query: TemplateStringsArray) => (query.join('?').includes('FROM whatsapp_config') ? Array(h.numbers).fill({}) : h.row ? [h.row] : []),
    $executeRaw: async (query: TemplateStringsArray | { sql: string; values: unknown[] }) => {
      const text = 'sql' in query ? query.sql : query.join('?');
      h.statements.push({ text, values: 'sql' in query ? query.values : [] });
      if (text.includes('DELETE FROM message_templates')) h.row = null;
      return 1;
    },
  }),
}));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('./encryption', () => ({ decrypt: h.decrypt }));
vi.mock('./template-number', () => ({ loadTemplateNumberConfig: h.number }));
vi.mock('./template-organise', () => ({
  TEMPLATE_DELETE_JOB: 'whatsapp.template_delete',
  templateUsage: async (_tx: unknown, _account: string, [row]: { id: string }[]) =>
    ({ [row.id]: { flows: 0, automations: 0, sequences: 0, blocking: h.blocking } }),
}));
vi.mock('./meta-api', async (importOriginal) => ({
  MetaApiError: (await importOriginal<typeof import('./meta-api')>()).MetaApiError,
  deleteMessageTemplate: h.remove,
}));
import { MetaApiError } from './meta-api';
import { NoNumberError } from './numbers';
import { runTemplateDelete } from './template-delete-job';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', ID = '22222222-2222-4222-8222-222222222222';
const run = (lastAttempt = false) => runTemplateDelete(ACCOUNT, { templateId: ID }, lastAttempt);
const deleted = () => h.statements.some((s) => s.text.includes('DELETE FROM message_templates'));
/** The reason the mark was cleared with, if it was. */
const reason = () => h.statements.find((s) => s.text.includes('delete_error'))?.values[0];
let logs: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', '');
  h.row = { id: ID, name: 'secret_promo', language: 'en_US', meta_template_id: 'meta-1', waba_id: 'WABA-1', delete_requested_at: new Date() };
  h.blocking = 0;
  h.numbers = 1;
  h.statements = [];
  h.remove.mockReset().mockResolvedValue(undefined);
  h.number.mockReset().mockResolvedValue({ waba_id: 'WABA-1', access_token: 'enc' });
  h.decrypt.mockReset().mockReturnValue('secret-token');
  logs = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
});
afterEach(() => {
  const printed = JSON.stringify(logs.map((log) => log.mock.calls));
  for (const secret of ['secret_promo', 'secret-token', 'Meta says']) expect(printed).not.toContain(secret);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('runTemplateDelete', () => {
  it('deletes once at Meta, then the row; a second run finds nothing to do', async () => {
    await run();
    expect(h.remove).toHaveBeenCalledExactlyOnceWith({ wabaId: 'WABA-1', accessToken: 'secret-token', name: 'secret_promo', metaTemplateId: 'meta-1' });
    expect(deleted()).toBe(true);
    await run();
    expect(h.remove).toHaveBeenCalledTimes(1);
  });

  it('never reaches Meta while a campaign uses it, or with the switch off', async () => {
    h.blocking = 1;
    await run();
    expect(reason()).toBe('in_use');
    h.statements = [];
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    await run();
    expect(reason()).toBe('switch_off');
    expect(h.remove).not.toHaveBeenCalled();
    expect(deleted()).toBe(false);
  });

  it.each([
    ['a timeout', new Error('Meta says timeout')],
    ['a 5xx', new MetaApiError('Meta says 500', { httpStatus: 500 })],
    ['a 429', new MetaApiError('Meta says slow down', { httpStatus: 429 })],
    ['a rate limit sent as 400', new MetaApiError('Meta says limit', { httpStatus: 400, code: 80008 })],
  ])('tries again after %s and gives up on the last attempt', async (_name, error) => {
    h.remove.mockRejectedValue(error);
    await expect(run()).rejects.toThrow(/^Template delete did not finish/);
    expect(reason()).toBeUndefined();
    await run(true);
    expect(reason()).toBe('meta_failed');
    expect(deleted()).toBe(false);
  });

  it('stops at once when Meta refuses', async () => {
    h.remove.mockRejectedValue(new MetaApiError('Meta says no', { httpStatus: 400, code: 100 }));
    await run();
    expect(reason()).toBe('meta_refused');
    expect(deleted()).toBe(false);
  });

  it('stops when the number is gone or its token cannot be read', async () => {
    h.number.mockResolvedValueOnce(null);
    await run();
    expect(reason()).toBe('not_configured');
    h.statements = [];
    h.decrypt.mockImplementationOnce(() => { throw new Error('bad key'); });
    await run();
    expect(reason()).toBe('not_configured');
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('tries again when the number could not be read, and stops only when there is none', async () => {
    h.number.mockRejectedValue(new NoNumberError('none'));
    await expect(run()).rejects.toThrow(/^Template number could not be read/);
    expect(reason()).toBeUndefined();
    await run(true);
    expect(reason()).toBe('meta_failed');
    h.statements = [];
    h.numbers = 0;
    await run();
    expect(reason()).toBe('not_configured');
    h.statements = [];
    h.numbers = 1;
    h.number.mockRejectedValue(new NoNumberError('not_found'));
    await run();
    expect(reason()).toBe('not_configured');
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('deletes a draft, and everything in a dry run, without Meta', async () => {
    h.row = { ...h.row, meta_template_id: null };
    await run();
    expect(deleted()).toBe(true);
    h.statements = [];
    h.row = { id: ID, name: 'secret_promo', language: 'en_US', meta_template_id: 'meta-1', waba_id: null, delete_requested_at: new Date() };
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true');
    await run();
    expect(deleted()).toBe(true);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.number).not.toHaveBeenCalled();
  });

  it('refuses a payload without a template id', async () => {
    await expect(runTemplateDelete(ACCOUNT, { templateId: 'x' }, false)).rejects.toThrow('Invalid template delete payload');
  });
});
