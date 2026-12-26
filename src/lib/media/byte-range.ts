// The byte range of a playback request: call recordings, stored media and WhatsApp media. A browser needs it to seek.

/** One `bytes=a-b` or `bytes=a-` range of a file of `size` bytes; null (the whole file) for anything else. */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d{1,12})-(\d{0,12})$/.exec(header?.trim() ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  return start >= size ? 'unsatisfiable' : { start, end };
}

/** The header when it asks for one range parseByteRange reads; undefined when the whole file is the answer. */
export const singleRange = (header: string | null): string | undefined =>
  parseByteRange(header, Number.MAX_SAFE_INTEGER) ? header!.trim() : undefined;
