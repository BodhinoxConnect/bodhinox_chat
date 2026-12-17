// Whether a number stored in a CRM is this contact's number (v2.1-d). CRMs hold numbers as people typed them: with or without the country
// code, with a trunk 0, with spaces. phonesMatch (whatsapp/phone-utils) compares the last 8 digits only, which could link the wrong person.

/**
 * 'same': written with its country code and equal to ours. 'possible': equal once a country code is put in front, so it may belong to somebody in
 * another country: never link on it. Null: another number. `e164` is ours, with its country code. `stored` is what the CRM holds.
 */
export function phoneMatch(e164: string, stored: string | null | undefined): 'same' | 'possible' | null {
  if (!stored) return null;
  const ours = e164.replace(/\D/g, '');
  const raw = stored.trim();
  const theirs = raw.replace(/\D/g, '');
  if (!ours || !theirs) return null;
  // Written with a country code: only the same number counts.
  if (raw.startsWith('+')) return theirs === ours ? 'same' : null;
  if (theirs.startsWith('00')) return theirs.slice(2) === ours ? 'same' : null;
  // Our digits without a +. Up to 11 digits can also be a whole national number: 6591234567 is Singapore with its code, or an Indian mobile.
  if (theirs === ours) return ours.length >= 12 ? 'same' : 'possible';
  // Written the national way: ours is that number with a country code of 1 to 3 digits in front.
  const national = theirs.replace(/^0+/, '');
  const code = ours.length - national.length;
  return national.length >= 8 && code >= 1 && code <= 3 && ours.endsWith(national) ? 'possible' : null;
}

/** True only when the stored number is certainly ours. */
export const samePhone = (e164: string, stored: string | null | undefined): boolean => phoneMatch(e164, stored) === 'same';
