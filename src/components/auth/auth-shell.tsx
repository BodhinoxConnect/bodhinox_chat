import type { ReactNode } from 'react';
import { AuthScene } from './auth-scene';

const brandSrcSet = (name: string) => `/brand/${name}@1x.webp 1x, /brand/${name}@2x.webp 2x, /brand/${name}@3x.webp 3x`;

/** The Bodhinox Connect logo, for light and dark. */
function BrandLogo({ className }: { className?: string }) {
  return (
    <span role="img" aria-label="Bodhinox Connect" className={className}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/bodhinox-connect-light@2x.webp" srcSet={brandSrcSet('bodhinox-connect-light')} alt="" width={139} height={44} className="h-11 w-auto dark:hidden" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/bodhinox-connect-dark@2x.webp" srcSet={brandSrcSet('bodhinox-connect-dark')} alt="" width={139} height={44} className="hidden h-11 w-auto dark:block" />
    </span>
  );
}

/**
 * The frame of a signed-out page: the brand side (logo, headline and a chat that turns into an order)
 * beside the form. Below 1024px the brand side goes and the logo sits above the form.
 */
export function AuthShell({ headline, children }: { headline: string; children: ReactNode }) {
  return (
    <div className="bg-card grid min-h-dvh lg:grid-cols-[45fr_55fr]">
      <aside className="sticky top-0 hidden h-dvh min-h-[600px] flex-col overflow-hidden bg-[#fff1e2] lg:flex dark:bg-[#1d1611]">
        <div className="px-9 pt-9 xl:px-12">
          <BrandLogo />
          <p className="mt-7 max-w-[24ch] text-[32px] leading-[1.15] font-semibold tracking-tight text-balance text-[#3b1d08] xl:text-[38px] dark:text-[#ffe9d6]">
            {headline}
          </p>
        </div>
        <AuthScene />
      </aside>
      <main className="relative flex flex-col items-center px-5 py-8 sm:px-8 lg:justify-center lg:py-20">
        <BrandLogo className="mb-10 sm:mt-6 lg:hidden" />
        <div className="w-full max-w-[400px]">{children}</div>
      </main>
    </div>
  );
}
