'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Search } from 'lucide-react';
import { useShopPath } from '@/components/shop-public/shop-nav';
import { categoryPath, productPath } from '@/lib/commerce/shop-paths';
import { priceText } from './price-text';

export const SEARCH_DEBOUNCE_MS = 250;
export const SEARCH_MIN_CHARS = 2;

export interface SearchLabels { label: string; placeholder: string; submit: string; suggestions: string; noMatches: string }
interface Suggestion { id: string; slug: string | null; name: string; category: string | null; image?: string | null; priceMinor?: number; varied?: boolean }
interface Place { id: string; slug: string | null; name: string }
interface Found { suggestions: Suggestion[]; categories: Place[]; collections: Place[]; currency: string | null }
const NOTHING: Found = { suggestions: [], categories: [], collections: [], currency: null };

/** Recent searches, kept only in the visitor's browser: at most 5 a shop, newest first. Storage may be blocked; then nothing shows. */
export const RECENT_SEARCHES = 5;
const key = (handle: string) => `bodhinox-searches:${handle}`;

export function readSearches(handle: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key(handle)) ?? '[]');
    return Array.isArray(value) ? value.filter((q): q is string => typeof q === 'string' && q.length > 0 && q.length <= 60).slice(0, RECENT_SEARCHES) : [];
  } catch {
    return [];
  }
}

export function rememberSearch(handle: string, typed: string): void {
  const query = typed.trim().slice(0, 60);
  if (query.length < SEARCH_MIN_CHARS) return;
  try {
    window.localStorage.setItem(key(handle), JSON.stringify([query, ...readSearches(handle).filter((q) => q !== query)].slice(0, RECENT_SEARCHES)));
  } catch { /* storage blocked: nothing remembered */ }
}

/** The words of the open list only, so the box itself needs none but its labels. */
function Word({ k }: { k: 'recent' | 'clearRecent' | 'categories' | 'collections' | 'from' }) {
  const t = useTranslations('ShopPublic');
  return <>{k === 'from' ? t('from') : t(`search.${k}`)}</>;
}

/** A price in the page's language. Drawn in the browser only. */
const money = (minor: number, currency: string | null) => priceText(minor, currency, document.documentElement.lang || 'en');

interface Row { key: string; path: string; search: string; group?: 'recent' | 'categories' | 'collections'; content: ReactNode }

/**
 * The shop's search box: a plain GET form to /s/<handle>/search (works without JavaScript) with a debounced suggestion list
 * of products with their picture and price, matching categories and collections (a combobox: arrow keys move, Enter opens, Escape
 * closes), and this browser's recent searches while the box is empty. `preview` shows the box without calling the server (the theme editor).
 */
export function ShopSearch({ handle, labels, preview = false }: { handle: string; labels: SearchLabels; preview?: boolean }) {
  const router = useRouter();
  const shopPath = useShopPath();
  const uid = useId();
  const listId = `${uid}-list`;
  const [value, setValue] = useState('');
  const [found, setFound] = useState<Found>(NOTHING);
  const [recent, setRecent] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [asked, setAsked] = useState('');
  const latest = useRef(0);

  useEffect(() => {
    const query = value.trim();
    if (preview || query.length < SEARCH_MIN_CHARS) return;
    const id = ++latest.current;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/public/store/${handle}/search?q=${encodeURIComponent(query)}`, { signal: controller.signal, credentials: 'same-origin' });
        if (!res.ok || id !== latest.current) return;
        const data = await res.json() as Partial<Found>;
        const list = <T,>(value: T[] | undefined, most: number): T[] => (Array.isArray(value) ? value.slice(0, most) : []);
        setFound({ suggestions: list(data.suggestions, 8), categories: list(data.categories, 3), collections: list(data.collections, 3), currency: data.currency ?? null });
        setAsked(query);
        setActive(-1);
        setOpen(true);
      } catch { /* aborted or offline: the form still works */ }
    }, SEARCH_DEBOUNCE_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [value, handle, preview]);

  // Suggestions only for a query long enough to have been asked (the effect leaves stale answers alone); recent searches in an empty box.
  const typed = value.trim();
  const searchPath = (query: string) => `/s/${handle}/search?q=${encodeURIComponent(query)}`;
  const place = (group: 'categories' | 'collections', item: Place, path: string): Row =>
    ({ key: `${group}-${item.id}`, path, search: typed, group, content: <span className="font-medium [overflow-wrap:anywhere]">{item.name}</span> });
  const rows: Row[] = !open || preview ? [] : !typed
    ? recent.map((query) => ({ key: `recent-${query}`, path: searchPath(query), search: query, group: 'recent', content: <span className="[overflow-wrap:anywhere]">{query}</span> }))
    : typed.length < SEARCH_MIN_CHARS ? [] : [
      ...found.suggestions.map((item): Row => ({
        key: item.id, path: productPath(handle, item), search: typed,
        content: (
          <span className="flex min-w-0 items-center gap-3">
            {item.image
              // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route
              ? <img src={`${item.image}?w=320`} alt="" loading="lazy" className="size-10 shrink-0 rounded-[min(var(--shop-radius),8px)] object-cover" />
              : <span aria-hidden className="size-10 shrink-0 rounded-[min(var(--shop-radius),8px)] bg-black/5" />}
            <span className="min-w-0 flex-1">
              <span className="block font-medium [overflow-wrap:anywhere]">{item.name}</span>
              {item.category && <span className="block text-xs opacity-70">{item.category}</span>}
            </span>
            {item.priceMinor !== undefined && <span className="shrink-0 text-sm">{item.varied && <><Word k="from" /> </>}{money(item.priceMinor, found.currency)}</span>}
          </span>
        ),
      })),
      ...found.categories.map((item) => place('categories', item, categoryPath(handle, item))),
      ...found.collections.map((item) => place('collections', item, `/s/${handle}/collections/${item.slug}`)),
    ];
  const showList = rows.length > 0;
  const none = open && !preview && !showList && typed.length >= SEARCH_MIN_CHARS && !!asked;
  const go = (row: Row) => { rememberSearch(handle, row.search); setOpen(false); router.push(shopPath(row.path)); };
  const showRecent = () => { if (preview) return; const kept = readSearches(handle); setRecent(kept); setOpen(kept.length > 0); setActive(-1); };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { setOpen(false); setActive(-1); return; }
    if (!showList) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive((i) => (i + 1) % rows.length); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((i) => (i <= 0 ? rows.length - 1 : i - 1)); }
    else if (event.key === 'Enter' && rows[active]) { event.preventDefault(); go(rows[active]); }
  };

  return (
    <form role="search" action={shopPath(`/s/${handle}/search`)} method="get" className="relative"
      onSubmit={(e) => { if (preview) e.preventDefault(); else rememberSearch(handle, value); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <label htmlFor={`${uid}-q`} className="sr-only">{labels.label}</label>
      <div className="flex items-center gap-2 rounded-[var(--shop-radius)] border border-black/20 bg-[var(--shop-surface)] px-3">
        <Search className="size-4 shrink-0 opacity-70" aria-hidden />
        <input id={`${uid}-q`} name="q" type="search" value={value} maxLength={60} autoComplete="off" enterKeyHint="search"
          placeholder={labels.placeholder} role="combobox" aria-expanded={showList} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={showList && rows[active] ? `${uid}-o${active}` : undefined}
          onChange={(e) => { setValue(e.target.value); setActive(-1); if (e.target.value.trim()) setOpen(false); else showRecent(); }}
          onFocus={() => { if (!typed) showRecent(); }} onKeyDown={onKeyDown}
          className="h-11 min-w-0 flex-1 bg-transparent text-base placeholder:opacity-60" />
        <button type="submit" className="h-9 shrink-0 rounded-[var(--shop-radius)] px-3 text-sm font-medium hover:bg-black/5">{labels.submit}</button>
      </div>
      <div hidden={!showList} className="absolute inset-x-0 top-full z-30 mt-1 max-h-96 overflow-auto rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-1 shadow-lg ring-1 ring-black/15">
        <ul id={listId} role="listbox" aria-label={labels.suggestions}>
          {rows.map((row, i) => [
            row.group && row.group !== rows[i - 1]?.group && (
              <li key={row.group} role="presentation" className="px-3 pb-1 pt-2 text-xs font-semibold opacity-70"><Word k={row.group} /></li>
            ),
            <li key={row.key} id={`${uid}-o${i}`} role="option" aria-selected={i === active}>
              <a href={shopPath(row.path)} tabIndex={-1} onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => { e.preventDefault(); go(row); }}
                className={`flex min-h-11 flex-col justify-center rounded-[var(--shop-radius)] px-3 py-1.5 text-sm ${i === active ? 'bg-black/10' : 'hover:bg-black/5'}`}>
                {row.content}
              </a>
            </li>,
          ])}
        </ul>
        {showList && !typed && (
          <button type="button" className="flex min-h-11 w-full items-center rounded-[var(--shop-radius)] px-3 text-sm underline underline-offset-4"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { try { window.localStorage.removeItem(key(handle)); } catch { /* storage blocked */ } setRecent([]); setOpen(false); }}>
            <Word k="clearRecent" />
          </button>
        )}
      </div>
      {none && (
        <p role="status" className="absolute inset-x-0 top-full z-30 mt-1 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] px-3 py-3 text-sm shadow-lg ring-1 ring-black/15">{labels.noMatches}</p>
      )}
    </form>
  );
}
