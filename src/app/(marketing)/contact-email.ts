// The public contact address for privacy, data deletion and support questions:
// SUPPORT_EMAIL (read at request time) when it is a plain address, otherwise the
// published default, so /contact always shows one.
const EMAIL = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

export const DEFAULT_SUPPORT_EMAIL = 'contact@bodhinoxconnect.in';

/** The operator's published business details (also in content/legal/*.md; keep them the same). */
export const BUSINESS = {
  udyam: 'UDYAM-AP-09-0078130',
  address: 'Boddavalasa, 19-124 Kondaveeti Sanakararao Narasannapeta 1, Narasannapeta, Andhra Pradesh 532421, India',
  phone: '+91 76758 16040',
  email: DEFAULT_SUPPORT_EMAIL,
} as const;

export function supportEmail(env: Record<string, string | undefined> = process.env): string {
  const value = env.SUPPORT_EMAIL?.trim() ?? '';
  return EMAIL.test(value) ? value : DEFAULT_SUPPORT_EMAIL;
}
