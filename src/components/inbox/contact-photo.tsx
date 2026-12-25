'use client';

// A contact's photo, falling back to the given initials when there is none or
// the image does not load (an Instagram profile photo's link expires until the
// weekly profile re-check refreshes it). No referrer is sent to the photo's host.

import { useState, type ReactNode } from 'react';

export function ContactPhoto({ src, alt = '', className, fallback }: {
  src: string | null | undefined;
  alt?: string;
  className?: string;
  /** Shown instead: the contact's initials. */
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <>{fallback}</>;
  return (
    // Contact photos come from WhatsApp or Instagram hosts, not the image optimiser.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      className={className}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
    />
  );
}
