// ca3-d1: the public text of the AI calling terms, content/legal/calling-terms.md, shown at /calling-terms. On its own, so a test can bring a text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Null while there is no text, or it cannot be read. The worker reads it too: Dockerfile.worker copies the folder. */
export function callingTermsText(): string | null {
  try {
    return readFileSync(join(process.cwd(), 'content', 'legal', 'calling-terms.md'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}
