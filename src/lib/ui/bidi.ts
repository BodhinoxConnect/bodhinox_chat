/**
 * Invisible characters that change the reading direction. In a customer's name they can reorder the text
 * around it ("gpj.exe" tricks), so names are shown without them. Message bodies keep theirs: real Arabic
 * or Hebrew text may need them, and dir="auto" isolates the paragraph. Display only; stored data is untouched.
 */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export function stripBidi(text: string): string {
  return text.replace(BIDI_CONTROLS, '');
}

/** A person's or workspace's name, ready to show or to put in a label. '' for none. */
export function safeName(text: string | null | undefined): string {
  return stripBidi(text ?? '').trim();
}
