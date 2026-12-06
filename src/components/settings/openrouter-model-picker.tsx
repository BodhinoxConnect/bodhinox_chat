'use client';

/**
 * OpenRouter model picker: a searchable list of every text model in OpenRouter's
 * public catalogue with its price per million tokens (in / out), a Free badge,
 * a "Free only" filter and a copy-id button. Picking a row sets the model id;
 * the model id text box beside it stays for ids that are not listed.
 */

import { useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { formatPricePerMillion, OPENROUTER_FREE_MODEL, type OpenRouterModel } from '@/lib/ai/openrouter';
import { SettingsBlock } from './settings-row';

/** Rows drawn at once; a search narrows the rest. */
const MAX_SHOWN = 100;

export function OpenRouterModelPicker({ models, loading, available, value, onChange, disabled }: {
  models: OpenRouterModel[];
  loading: boolean;
  available: boolean;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const t = useTranslations('Settings.openRouterPicker');
  const format = useFormatter();
  const [query, setQuery] = useState('');
  const [freeOnly, setFreeOnly] = useState(false);

  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return models.filter((m) => (!freeOnly || m.free)
      && words.every((w) => m.id.toLowerCase().includes(w) || m.name.toLowerCase().includes(w)));
  }, [models, query, freeOnly]);
  const shown = matches.slice(0, MAX_SHOWN);

  const copy = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };

  return (
    <SettingsBlock className="space-y-3">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">{t('title')}</span>
        <span className="text-xs text-muted-foreground">
          {loading ? t('loading') : !available ? t('unavailable') : t('hint')}
        </span>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Input
          type="search"
          aria-label={t('search')}
          placeholder={t('search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          disabled={disabled || loading}
          className="sm:flex-1"
        />
        <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-9">
          <Switch checked={freeOnly} onCheckedChange={(checked) => setFreeOnly(checked === true)} disabled={disabled || loading} />
          {t('freeOnly')}
        </label>
      </div>
      <div
        role="listbox"
        aria-label={t('title')}
        className="max-h-80 overflow-y-auto rounded-lg border border-separator"
      >
        {shown.length === 0 && !loading && (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t('noMatches')}</p>
        )}
        {shown.map((m) => {
          const selected = m.id === value;
          return (
            <div
              key={m.id}
              role="option"
              aria-selected={selected}
              tabIndex={disabled ? -1 : 0}
              onClick={() => { if (!disabled) onChange(m.id); }}
              onKeyDown={(e) => { if (!disabled && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onChange(m.id); } }}
              className={cn(
                'flex min-h-11 cursor-pointer items-center gap-3 border-b border-separator px-3 py-2 last:border-b-0 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none',
                selected && 'bg-muted',
                disabled && 'cursor-default opacity-60',
              )}
            >
              <Check aria-hidden className={cn('size-4 shrink-0 text-primary', !selected && 'invisible')} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm">{m.id === OPENROUTER_FREE_MODEL ? t('automaticFree') : m.name}</span>
                  {m.free && <Badge variant="secondary">{t('free')}</Badge>}
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">{m.id}</div>
              </div>
              <div className="max-w-28 shrink-0 text-right text-xs text-muted-foreground sm:max-w-none">
                {m.free ? t('mayBeSlow') : t('price', { input: formatPricePerMillion(m.inputPerMillion), output: formatPricePerMillion(m.outputPerMillion) })}
                {m.contextLength && <div>{t('context', { tokens: format.number(m.contextLength) })}</div>}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('copyId', { id: m.id })}
                className="size-11 shrink-0 sm:size-8"
                onClick={(e) => { e.stopPropagation(); void copy(m.id); }}
              >
                <Copy className="size-4" />
              </Button>
            </div>
          );
        })}
      </div>
      {matches.length > MAX_SHOWN && (
        <p className="text-xs text-muted-foreground">{t('showing', { shown: MAX_SHOWN, total: matches.length })}</p>
      )}
    </SettingsBlock>
  );
}
