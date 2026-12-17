import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: vi.fn() }));
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
import { sendFailure } from './jobs';

const smtp = (code: string, command: string, responseCode?: number, message = 'x') => Object.assign(new Error(message), { code, command, responseCode });

describe('what a failed send means', () => {
  it('calls a lost line unclear, whatever its code: the message may have arrived', () => {
    for (const code of ['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'EMESSAGE', 'ESTREAM', 'EPROTOCOL']) expect(sendFailure(smtp(code, 'CONN')), code).toBe('unclear');
    for (const error of [new Error('x'), null, undefined, 'x']) expect(sendFailure(error)).toBe('unclear');
  });
  it('blames the address only for a permanent refusal of that address', () => {
    expect(sendFailure(smtp('EENVELOPE', 'RCPT TO', 550))).toBe('address');
    expect(sendFailure(smtp('EENVELOPE', 'API', undefined, 'Invalid recipient "x"'))).toBe('address');
    expect(sendFailure(new StagingSendRefusedError('email'))).toBe('address');
    expect(sendFailure(smtp('EENVELOPE', 'API', undefined, 'Invalid sender "x"'))).toBe('server');
    for (const [command, reply] of [['RCPT TO', 450], ['MAIL FROM', 454], ['MAIL FROM', 550], ['DATA', 451]] as const) expect(sendFailure(smtp('EENVELOPE', command, reply)), `${command} ${reply}`).toBe('server');
    for (const code of ['EAUTH', 'EDNS', 'ETLS', 'ECONFIG', 'EOAUTH2']) expect(sendFailure(smtp(code, 'CONN')), code).toBe('server');
  });
});
