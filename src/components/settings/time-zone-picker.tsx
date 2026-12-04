'use client';

/**
 * The workspace time zone field: a searchable list of IANA zones (type "india", "kolkata" or
 * "new york"), each with its readable name and offset, and the current local time in the chosen
 * zone as confirmation. Same combobox pattern as the contact picker. Settings > Workspace and
 * Settings > Inbox > Working hours both use it for the one stored value.
 */
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { formatDate } from '@/lib/format/date';
import { timeZoneLabel, timeZoneOptions } from '@/lib/time/workspace-time';
import { cn } from '@/lib/utils';

const MAX_SHOWN = 80;

/** Zones whose IANA name or readable name contains every typed word (pure). */
export function filterTimeZones(zones: readonly { zone: string; label: string }[], query: string) {
  const words = query.toLowerCase().replace(/[_/]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return [...zones];
  return zones.filter(({ zone, label }) => {
    const text = `${zone.replace(/[_/]/g, ' ')} ${label}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export function TimeZonePicker({ id, value, onChange, disabled, className }: {
  id?: string;
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const t = useTranslations('TimeZonePicker');
  const locale = useLocale();
  const uid = useId();
  const listId = `${uid}-list`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  // The confirmation clock ticks once a minute.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const zones = useMemo(
    () => timeZoneOptions(value).map((zone) => ({ zone, label: timeZoneLabel(zone, locale) })),
    [value, locale],
  );
  const shown = useMemo(() => filterTimeZones(zones, query).slice(0, MAX_SHOWN), [zones, query]);
  const current = zones.find((z) => z.zone === value);

  function close() {
    setOpen(false);
    setQuery('');
    setActive(-1);
  }
  function pick(zone: string) {
    onChange(zone);
    close();
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) return setOpen(true);
      if (!shown.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + step + shown.length) % shown.length);
    } else if (event.key === 'Enter' && open) {
      const hit = shown[active] ?? (shown.length === 1 ? shown[0] : undefined);
      if (hit) {
        event.preventDefault();
        pick(hit.zone);
      }
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
    }
  }

  const row = 'flex w-full min-h-9 items-center gap-3 rounded-md px-2 text-left text-sm pointer-coarse:min-h-11';
  return (
    <div className={cn('space-y-1.5 sm:max-w-sm', className)}>
      <div className="relative">
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? `${uid}-o${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={t('search')}
          value={open ? query : value}
          onFocus={() => setOpen(true)}
          onBlur={close}
          onChange={(e) => { setQuery(e.target.value); setActive(-1); setOpen(true); }}
          onKeyDown={onKeyDown}
          className="h-9 w-full min-w-0 rounded-lg border border-input bg-muted px-2.5 text-base outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm pointer-coarse:h-11"
        />
        {open && (
          <div
            className="absolute inset-x-0 top-full z-50 mt-1 rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
            onMouseDown={(e) => e.preventDefault()}
          >
            <ul id={listId} role="listbox" aria-label={t('results')} className="max-h-72 overflow-y-auto">
              {shown.map((z, i) => (
                <li
                  key={z.zone}
                  id={`${uid}-o${i}`}
                  role="option"
                  aria-selected={z.zone === value}
                  onClick={() => pick(z.zone)}
                  onMouseEnter={() => setActive(i)}
                  className={cn(row, 'cursor-pointer', i === active && 'bg-accent')}
                >
                  <span className="min-w-0 flex-1">
                    <span className={cn('block truncate', z.zone === value && 'font-medium')}>{z.zone.replace(/_/g, ' ')}</span>
                    <span className="block truncate text-xs text-muted-foreground">{z.label}</span>
                  </span>
                </li>
              ))}
            </ul>
            {shown.length === 0 && <p role="status" className={cn(row, 'text-muted-foreground')}>{t('empty')}</p>}
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {current ? `${current.label} · ` : ''}
        {t('now', { time: formatDate(now, { style: 'datetime', locale, timeZone: value }) })}
      </p>
    </div>
  );
}
