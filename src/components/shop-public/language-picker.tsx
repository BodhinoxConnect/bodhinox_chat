'use client';

/** The buyer's language list in the footer. The pick is kept in a cookie of this shop, and the page opens again in it. */
import { useLocale } from 'next-intl';
import { Languages } from 'lucide-react';
import { SHOP_LOCALE_COOKIE, SHOP_LOCALE_NAMES, type ShopLocale } from '@/lib/commerce/shop-languages';
import { useOnShopHost } from './shop-nav';

export function LanguagePicker({ languages, base, label, preview }: { languages: readonly ShopLocale[]; base: string; label: string; preview?: boolean }) {
  const locale = useLocale();
  const own = useOnShopHost();
  return (
    <label className="inline-flex min-h-11 items-center gap-2">
      <Languages className="size-4 shrink-0" aria-hidden />
      <span className="sr-only">{label}</span>
      <select value={languages.find((code) => code === locale) ?? languages[0]} disabled={preview}
        onChange={(event) => {
          document.cookie = `${SHOP_LOCALE_COOKIE}=${event.target.value}; path=${own ? '/' : base}; max-age=31536000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
          location.reload();
        }}
        className="h-11 rounded-[var(--shop-button-radius)] border border-current/20 bg-transparent px-3 text-sm [&>option]:text-black">
        {languages.map((code) => <option key={code} value={code} lang={code} className="bg-white">{SHOP_LOCALE_NAMES[code]}</option>)}
      </select>
    </label>
  );
}
