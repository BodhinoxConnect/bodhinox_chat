// fix-c: the real mail transport against a local server that takes the whole message and then drops the line.
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authEmailTransport } from '@/lib/auth/email';
import { isUndelivered } from './digest';

afterEach(() => vi.unstubAllEnvs());

/** Answers like a mail server, counts complete messages and cuts the line right after the final dot. */
async function droppingServer() {
  let messages = 0;
  const server = net.createServer((socket) => {
    let data = false, buffer = '';
    socket.on('error', () => undefined);
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(data ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (data ? 5 : 2));
        if (data) { messages += 1; socket.destroy(); return; }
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

describe('a line lost after the message was handed over', () => {
  it('is unclear, not undelivered: the server already has the message', async () => {
    const server = await droppingServer();
    vi.stubEnv('SMTP_URL', server.url);
    vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.invalid');
    const transport = authEmailTransport();
    try {
      const error = await transport.sendMail({ from: 'noreply@example.invalid', to: 'a@example.invalid', subject: 'x', text: 'y' })
        .then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(isUndelivered(error)).toBe(false);
      expect(server.messages()).toBe(1);
    } finally {
      transport.close();
      await server.close();
    }
  });
});
