// Whether a number stored in a CRM is this contact's number (v2.1-d). CRMs hold numbers as people typed them: with or without the country
// code, with a trunk 0, with spaces. phonesMatch (whatsapp/phone-utils) compares the last 8 digits only, which could link the wrong person.

/** `e164` is ours, with its country code. `stored` is what the CRM holds. */
export function samePhone(e164: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const ours = e164.replace(/\D/g, '');
  const raw = stored.trim();
  const theirs = raw.replace(/\D/g, '');
  if (!ours || !theirs) return false;
  if (theirs === ours) return true;
  // Written with a country code: only the same number counts.
  if (raw.startsWith('+')) return false;
  if (theirs.startsWith('00')) return theirs.slice(2) === ours;
  // Written the national way: ours must be that number with a country code of 1 to 3 digits in front.
  const national = theirs.replace(/^0+/, '');
  const code = ours.length - national.length;
  return national.length >= 8 && code >= 1 && code <= 3 && ours.endsWith(national);
}
