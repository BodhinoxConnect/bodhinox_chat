// /calling-terms: the terms of AI phone calls from content/legal/calling-terms.md. Rendered at build time; 404 until that file exists. Settings links
// to it, the footer does not.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { callingTermsText } from '@/lib/voice/terms-text';
import { englishOnlyNote } from '../english-only';
import { LegalPage } from '../legal-page';

export const dynamic = 'force-static';

/** The title of the text itself. */
export function generateMetadata(): Metadata {
  const title = /^# (.+)$/m.exec(callingTermsText() ?? '')?.[1].trim();
  return title ? { title } : {};
}

export default async function CallingTermsPage() {
  if (callingTermsText() === null) notFound();
  return <LegalPage name="calling-terms" note={await englishOnlyNote()} />;
}
