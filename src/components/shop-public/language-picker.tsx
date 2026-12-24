'use client';

/** The buyer's language list in the footer. The pick is kept in a cookie of this shop, and the page opens again in it. */
import { useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Languages } from 'lucide-react';
import { SHOP_LOCALE_COOKIE, SHOP_LOCALE_NAMES, type ShopLocale } from '@/lib/commerce/shop-languages';
import { useOnShopHost } from './shop-nav';

export function LanguagePicker({ languages, base, label, preview }: { languages: readonly ShopLocale[]; base: string; label: string; preview?: boolean }) {
  const locale = useLocale();
  const t = useTranslations('ShopPublic');
  const own = useOnShopHost();
  const now = languages.find((code) => code === locale) ?? languages[0];
  // A pick with the arrow keys passes every language on the way, so it waits for the button.
  const [picked, setPicked] = useState<ShopLocale | null>(null);
  const byKeys = useRef(false);
  const open = (code: string) => {
    document.cookie = `${SHOP_LOCALE_COOKIE}=${code}; path=${own ? '/' : base}; max-age=31536000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
    location.reload();
  };
  return (
    <form className="inline-flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (picked) open(picked); }}>
    <label className="inline-flex min-h-11 items-center gap-2">
      <Languages className="size-4 shrink-0" aria-hidden />
      <span className="sr-only">{label}</span>
      <select value={picked ?? now} disabled={preview} onPointerDown={() => { byKeys.current = false; }} onKeyDown={() => { byKeys.current = true; }}
        onChange={(event) => { if (byKeys.current) setPicked(event.target.value as ShopLocale); else open(event.target.value); }}
        className="h-11 rounded-[var(--shop-button-radius)] border border-current/20 bg-transparent px-3 text-sm [&>option]:text-black">
        {languages.map((code) => <option key={code} value={code} lang={code} className="bg-white">{SHOP_LOCALE_NAMES[code]}</option>)}
      </select>
    </label>
    {picked && picked !== now && <button type="submit" className="h-11 rounded-[var(--shop-button-radius)] border border-current/20 px-4 text-sm font-medium">{t('apply')}</button>}
    </form>
  );
}
