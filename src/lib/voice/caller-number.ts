/**
 * The spellings of one caller's number, first the usual one: '00' is read as '+', and for India only a trunk 0 after 91 may
 * be there or not. In other countries that 0 can be part of the number (Italy: +39 0346 and +39 346 are two people), so
 * nothing is guessed there; phoneVariants(), which guesses, may retry a send but must not decide whose call it is.
 *
 * The one rule for linking a call to a contact, for matching Plivo's report and for erasure: what is linked is what is erased.
 */
export function callerSpellings(phone: string): [string, ...string[]] {
  const digits = phone.replace(/^00/, '');
  const india = /^910?([1-9]\d{9})$/.exec(digits);
  return india ? [`91${india[1]}`, `910${india[1]}`] : [digits];
}
