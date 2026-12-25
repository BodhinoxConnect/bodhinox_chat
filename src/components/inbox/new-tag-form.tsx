'use client';

// A new tag from the contact panel's Tags box: a name and a colour, like Labels.
// The new tag goes straight on the open contact. Owners and admins only (the tags
// resource's write role); the caller decides who sees it.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export const TAG_NAME_MAX = 50;

/** The tag colours Settings offers, so a tag made here looks like one made there (named by the label colour words). */
export const TAG_COLOURS = [
  { name: 'red', hex: '#ef4444' },
  { name: 'orange', hex: '#f97316' },
  { name: 'amber', hex: '#f59e0b' },
  { name: 'green', hex: '#10b981' },
  { name: 'teal', hex: '#06b6d4' },
  { name: 'blue', hex: '#3b82f6' },
  { name: 'violet', hex: '#8b5cf6' },
  { name: 'pink', hex: '#ec4899' },
];

/** Fired on window when a tag is made in the panel, so the inbox list reloads its tags. */
export const TAGS_CHANGED = 'inbox:tags-changed';

export function NewTagForm({ disabled, onCreate }: { disabled: boolean; /** Resolves true when the tag is made; the form then closes. */ onCreate: (name: string, colour: string) => Promise<boolean> }) {
  const t = useTranslations('Settings.tagsAndFields');
  const tLabels = useTranslations('Inbox.labels');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [colour, setColour] = useState(TAG_COLOURS[5].hex);

  if (!open) {
    return (
      <Button type="button" size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" disabled={disabled} onClick={() => setOpen(true)}>
        <Plus className="size-3.5" aria-hidden />
        {t('addTag')}
      </Button>
    );
  }
  return (
    <form
      className="border-border space-y-2 border-t pt-2"
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) return;
        void onCreate(name.trim(), colour).then((made) => {
          if (!made) return;
          setName('');
          setOpen(false);
        });
      }}
    >
      <Input
        autoFocus
        value={name}
        maxLength={TAG_NAME_MAX}
        onChange={(event) => setName(event.target.value)}
        placeholder={t('tagNameLabel')}
        aria-label={t('tagNameLabel')}
        disabled={disabled}
        className="h-8 text-xs"
      />
      <fieldset className="flex flex-wrap gap-1.5" disabled={disabled}>
        <legend className="sr-only">{tLabels('color')}</legend>
        {TAG_COLOURS.map((option) => (
          <button
            key={option.hex}
            type="button"
            aria-pressed={colour === option.hex}
            aria-label={tLabels(`colors.${option.name}`)}
            title={tLabels(`colors.${option.name}`)}
            onClick={() => setColour(option.hex)}
            className={cn(
              'focus-visible:ring-ring flex size-6 items-center justify-center rounded-full border outline-none focus-visible:ring-2',
              colour === option.hex ? 'border-foreground' : 'border-transparent',
            )}
          >
            <span aria-hidden className="size-3 rounded-full" style={{ backgroundColor: option.hex }} />
          </button>
        ))}
      </fieldset>
      <div className="flex gap-1.5">
        <Button type="submit" size="sm" className="h-7 gap-1 text-xs" disabled={disabled || !name.trim()}>
          <Plus className="size-3.5" aria-hidden />
          {t('addTag')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setOpen(false)}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}
