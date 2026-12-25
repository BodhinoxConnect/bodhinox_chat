import type { Metadata, Viewport } from "next";
import { NextIntlClientProvider } from 'next-intl';
import { BrowserMessages } from '@/i18n/browser-messages-bridge';
import { StagingRibbon } from '@/components/layout/staging-ribbon';
import { isStaging } from '@/lib/runtime/app-env';
import { getLocale, getMessages, getTranslations } from 'next-intl/server';
import {
  Inter, Noto_Sans_Arabic, Noto_Sans_Bengali, Noto_Sans_Devanagari, Noto_Sans_Gujarati, Noto_Sans_Gurmukhi,
  Noto_Sans_Kannada, Noto_Sans_Malayalam, Noto_Sans_Tamil, Noto_Sans_Telugu,
} from "next/font/google";
import Script from "next/script";
import { headers } from "next/headers";
import "./globals.css";
import { ThemeProvider } from "@/hooks/use-theme";
import { baseLocale, LOCALE_META, localeDir, type AppLocale } from "@/lib/i18n/locales";
import { publicBaseUrl } from "@/lib/public-base-url";
import { AppDirection } from "@/components/app-direction";
import { ThemedToaster } from "@/components/themed-toaster";
import { clientMessages } from "@/lib/webchat/frame-messages";
import {
  DEFAULT_MODE,
  DEFAULT_THEME,
  MODE_STORAGE_KEY,
  MODES,
  STORAGE_KEY,
  THEME_IDS,
} from "@/lib/themes";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

// Added to <html> only for a Devanagari language (globals.css reads it under :lang(hi) and :lang(mr)).
const devanagari = Noto_Sans_Devanagari({
  variable: "--font-devanagari",
  subsets: ["devanagari"],
  preload: false,
  display: "swap",
});

// The same for Arabic (:lang(ar)).
const arabic = Noto_Sans_Arabic({
  variable: "--font-arabic",
  subsets: ["arabic"],
  preload: false,
  display: "swap",
});

// One font per other Indian script (:lang(te) and so on). A page carries only its own script's variable and downloads only that font.
const telugu = Noto_Sans_Telugu({ variable: "--font-telugu", subsets: ["telugu"], preload: false, display: "swap" });
const tamil = Noto_Sans_Tamil({ variable: "--font-tamil", subsets: ["tamil"], preload: false, display: "swap" });
const kannada = Noto_Sans_Kannada({ variable: "--font-kannada", subsets: ["kannada"], preload: false, display: "swap" });
const malayalam = Noto_Sans_Malayalam({ variable: "--font-malayalam", subsets: ["malayalam"], preload: false, display: "swap" });
const bengali = Noto_Sans_Bengali({ variable: "--font-bengali", subsets: ["bengali"], preload: false, display: "swap" });
const gujarati = Noto_Sans_Gujarati({ variable: "--font-gujarati", subsets: ["gujarati"], preload: false, display: "swap" });
const gurmukhi = Noto_Sans_Gurmukhi({ variable: "--font-gurmukhi", subsets: ["gurmukhi"], preload: false, display: "swap" });

/** The class that defines a script's font variable; none for the scripts Inter or the device draws. */
const SCRIPT_FONT: Partial<Record<(typeof LOCALE_META)[AppLocale]["font"], string>> = {
  devanagari: devanagari.variable,
  telugu: telugu.variable,
  tamil: tamil.variable,
  kannada: kannada.variable,
  malayalam: malayalam.variable,
  bengali: bengali.variable,
  gujarati: gujarati.variable,
  gurmukhi: gurmukhi.variable,
  arabic: arabic.variable,
};

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Metadata");
  return {
    ...metadata,
    metadataBase: publicBaseUrl(),
    description: t("description"),
  };
}

const metadata: Metadata = {
  title: {
    default: "Bodhinox Connect",
    template: "%s — Bodhinox Connect",
  },
  robots: {
    index: false,
    follow: false,
  },
  formatDetection: {
    email: false,
    address: false,
    telephone: false,
  },
};

export const viewport: Viewport = {
  themeColor: "#f8f7f4",
  colorScheme: "dark light",
};

// Inline boot script — runs before React hydrates so the user's
// chosen accent (data-theme) AND mode (data-mode) are on the <html>
// element before first paint. Without this every page load flashes
// the server-rendered defaults for a frame before the React tree
// mounts and applies the picked values.
//
// Kept dependency-free (no imports, no JSX) — must be a string the
// browser can run as a single <script>. Knowledge of valid ids is
// sourced from the THEME_IDS / MODES constants so adding one doesn't
// silently break the boot path.
const THEME_BOOT_SCRIPT = `
(function(){
  var d = document.documentElement;
  try {
    var THEME_KEY = ${JSON.stringify(STORAGE_KEY)};
    var THEME_DEFAULT = ${JSON.stringify(DEFAULT_THEME)};
    var THEMES = ${JSON.stringify(THEME_IDS)};
    var savedTheme = localStorage.getItem(THEME_KEY);
    d.dataset.theme = THEMES.indexOf(savedTheme) !== -1 ? savedTheme : THEME_DEFAULT;

    var MODE_KEY = ${JSON.stringify(MODE_STORAGE_KEY)};
    var MODE_DEFAULT = ${JSON.stringify(DEFAULT_MODE)};
    var MODES = ${JSON.stringify(MODES)};
    var savedMode = localStorage.getItem(MODE_KEY);
    d.dataset.mode = MODES.indexOf(savedMode) !== -1 ? savedMode : MODE_DEFAULT;
  } catch (_e) {
    d.dataset.theme = ${JSON.stringify(DEFAULT_THEME)};
    d.dataset.mode = ${JSON.stringify(DEFAULT_MODE)};
  }
})();
`;

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The tag for Intl and next-intl ("mr-u-nu-latn"), and the plain language code for everything else ("mr").
  const locale = await getLocale();
  const code = baseLocale(locale);
  const dir = localeDir(code);
  const font = SCRIPT_FONT[LOCALE_META[code as AppLocale]?.font];
  const scriptFont = font ? `${font} ` : "";
  const messages = await getMessages();
  // The website chat frame (v1.2-w4) gets only its own small catalogue; see src/lib/webchat/frame-messages.ts.
  const clientCatalogue = await clientMessages(messages, async () => (await headers()).get("x-webchat-frame"));
  // The hand-off page's policy runs inline scripts by nonce only (src/proxy.ts). Read only for a marked page, so static pages stay static.
  const nonce = clientCatalogue === messages ? undefined : (await headers()).get("x-nonce") ?? undefined;

  return (
    <html
      lang={code}
      dir={dir}
      data-theme={DEFAULT_THEME}
      data-mode={DEFAULT_MODE}
      className={`${inter.variable} ${scriptFont}h-full antialiased`}
      // The `theme-boot` script below rewrites `data-theme` and
      // `data-mode` on <html> from localStorage before React hydrates,
      // so for any non-default choice the client DOM intentionally
      // differs from the server-rendered defaults. suppressHydration-
      // Warning silences the expected mismatch — it only applies to
      // this element's own attributes, so genuine mismatches in
      // children still surface.
      suppressHydrationWarning
    >
      <head>
        <Script
          id="theme-boot"
          strategy="beforeInteractive"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }}
        />
      </head>
      <body className="min-h-full bg-background text-foreground font-sans">
        <NextIntlClientProvider messages={clientCatalogue} locale={locale}>
          {isStaging() ? <StagingRibbon /> : null}
          <BrowserMessages>
            <AppDirection dir={dir}>
              <ThemeProvider>
                {children}
                <ThemedToaster />
              </ThemeProvider>
            </AppDirection>
          </BrowserMessages>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
