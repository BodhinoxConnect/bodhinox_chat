// fix-c: the real mail transport against a local server that ends the session before or after it has the message.
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authEmailTransport } from '@/lib/auth/email';
import { isUndelivered } from './digest';

afterEach(() => vi.unstubAllEnvs());

type Ending = 'close without a greeting' | '421 at EHLO' | 'close after DATA' | '421 after DATA';

/** Answers like a mail server, counts complete messages and ends the session at the given point. */
async function droppingServer(ending: Ending) {
  let messages = 0;
  const server = net.createServer((socket) => {
    let data = false, buffer = '';
    socket.on('error', () => undefined);
    if (ending === 'close without a greeting') { socket.end(); return; }
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(data ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (data ? 5 : 2));
        if (data) {
          messages += 1;
          if (ending === '421 after DATA') socket.end('421 closing\r\n'); else socket.destroy();
          return;
        }
        if (ending === '421 at EHLO') { socket.end('421 too busy\r\n'); return; }
        data = /^DATA/i.test(line);
        socket.write(data ? '354 go\r\n' : /^QUIT/i.test(line) ? '221 bye\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `smtp://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    messages: () => messages,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('a session the mail server ends', () => {
  it.each<{ ending: Ending; command: string; undelivered: boolean; messages: number }>([
    { ending: '421 at EHLO', command: 'EHLO', undelivered: true, messages: 0 },
    // Nothing left here either, but the error is the same as the next one, so it is not sent again.
    { ending: 'close without a greeting', command: 'CONN', undelivered: false, messages: 0 },
    { ending: 'close after DATA', command: 'CONN', undelivered: false, messages: 1 },
    { ending: '421 after DATA', command: 'DATA', undelivered: false, messages: 1 },
  ])('$ending: undelivered $undelivered', async ({ ending, command, undelivered, messages }) => {
    const server = await droppingServer(ending);
    vi.stubEnv('SMTP_URL', server.url);
    vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.invalid');
    const transport = authEmailTransport();
    try {
      const error = await transport.sendMail({ from: 'noreply@example.invalid', to: 'a@example.invalid', subject: 'x', text: 'y' })
        .then(() => null, (e: unknown) => e);
      expect(error).toMatchObject({ code: ending === '421 after DATA' ? 'EMESSAGE' : 'ECONNECTION', command });
      expect(isUndelivered(error)).toBe(undelivered);
      expect(server.messages()).toBe(messages);
    } finally {
      transport.close();
      await server.close();
    }
  });
});
