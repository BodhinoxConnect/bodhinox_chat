import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { LucideIcon } from 'lucide-react';
import { AuthScene } from './auth-scene';

const brandSrcSet = (name: string) =>
  `/brand/${name}@1x.webp 1x, /brand/${name}@2x.webp 2x, /brand/${name}@3x.webp 3x`;

/** The Bodhinox Connect logo, for light and dark. */
function BrandLogo({ className }: { className?: string }) {
  return (
    <span role="img" aria-label="Bodhinox Connect" className={className}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brand/bodhinox-connect-light@2x.webp"
        srcSet={brandSrcSet('bodhinox-connect-light')}
        alt=""
        width={139}
        height={44}
        className="h-11 w-auto dark:hidden"
      />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brand/bodhinox-connect-dark@2x.webp"
        srcSet={brandSrcSet('bodhinox-connect-dark')}
        alt=""
        width={139}
        height={44}
        className="hidden h-11 w-auto dark:block"
      />
    </span>
  );
}

/**
 * The frame of every account page (sign in, sign up, password, email and invitation pages): the brand side (logo, headline and a chat that turns into an order)
 * beside the form. Below 1024px the brand side goes and the logo sits above the form.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  const t = useTranslations('LoginPage.scene');
  return (
    <div className="bg-card grid min-h-dvh lg:grid-cols-[45fr_55fr]">
      <aside className="sticky top-0 hidden h-dvh min-h-[600px] flex-col overflow-hidden bg-[#fff1e2] lg:flex dark:bg-[#1d1611]">
        <div className="px-9 pt-9 xl:px-12">
          <BrandLogo />
          <p className="mt-7 max-w-[24ch] text-[32px] leading-[1.15] font-semibold tracking-tight text-balance text-[#3b1d08] xl:text-[38px] dark:text-[#ffe9d6]">
            {t('headline')}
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

/** The title of an account page. The icon is for a result or an invitation, not for a plain form. */
export function AuthHeader({
  icon: Icon,
  title,
  children,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="mb-7">
      {Icon && (
        <span className="bg-primary/10 mb-4 flex size-12 items-center justify-center rounded-xl">
          <Icon className="text-primary size-6" aria-hidden />
        </span>
      )}
      <h1 className="text-foreground text-[28px] leading-tight font-semibold tracking-tight break-words">
        {title}
      </h1>
      {children && (
        <p className="text-muted-foreground mt-1.5 text-[15px] break-words">
          {children}
        </p>
      )}
    </header>
  );
}

export function AuthError({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="text-destructive rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm"
    >
      {children}
    </div>
  );
}

/** While a link or an invitation is being checked. */
export function AuthChecking({
  icon: Icon,
  children,
}: {
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <p
      role="status"
      className="text-muted-foreground flex items-center gap-2 text-[15px]"
    >
      <Icon className="size-4 animate-spin" aria-hidden />
      {children}
    </p>
  );
}
