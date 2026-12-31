/** Content-Disposition of a download: an ASCII fallback plus the UTF-8 name (RFC 6266). A half emoji left by a shortened name becomes U+FFFD. */
export function attachmentDisposition(name: string): string {
  const whole = Buffer.from(name, 'utf8').toString('utf8');
  return `attachment; filename="${whole.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(whole).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
}
