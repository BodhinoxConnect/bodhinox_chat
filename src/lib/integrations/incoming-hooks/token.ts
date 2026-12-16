import { createHash, randomBytes } from 'node:crypto';

/** `bhk_` plus the first 8 characters of the secret: enough to tell two links apart, useless to guess the rest. */
const PREFIX_CHARS = 12;

/** A new link token: 256 random bits. Only the hash and the prefix are stored; the plaintext is shown once. */
export function generateHookToken(): { plaintext: string; hash: string; prefix: string } {
  const plaintext = `bhk_${randomBytes(32).toString('base64url')}`;
  return { plaintext, hash: hashHookToken(plaintext), prefix: plaintext.slice(0, PREFIX_CHARS) };
}

export const hashHookToken = (plaintext: string): string => createHash('sha256').update(plaintext).digest('hex');

/** The address an outside tool posts to. It holds the token, so never log it. */
export function hookUrl(token: string): string {
  const base = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  return `${new URL(base).origin}/api/hooks/in/${token}`;
}
