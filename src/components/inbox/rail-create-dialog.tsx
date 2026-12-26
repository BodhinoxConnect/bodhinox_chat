'use client';

// "New label" / "New tag" from the inbox rail: a name and a colour, nothing else. A saved view takes a name only.
// `toggle` adds one switch under the colours (a label that is a topic). The caller does the write (the labels route, or the tags resource) and says whether it worked.
import { useRef, useState } from 'react';
import { Bookmark, Check, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

export interface RailColour {
  value: string;
  label: string;
  /** Tailwind classes for the swatch (labels), or none when `hex` is given (tags). */
  className?: string;
  hex?: string;
}

export function RailCreateDialog({
  open,
  onOpenChange,
  title,
  nameLabel,
  note,
  colourLabel,
  submitLabel,
  cancelLabel,
  colours = [],
  defaultColour = '',
  maxLength = 40,
  toggle,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  nameLabel: string;
  /** Shown in place of the colours when there are none. */
  note?: string;
  colourLabel?: string;
  submitLabel: string;
  cancelLabel: string;
  colours?: RailColour[];
  defaultColour?: string;
  maxLength?: number;
  toggle?: { label: string; hint: string };
  /** Resolves true once created; false keeps the window open (the caller has said why). */
  onCreate: (name: string, colour: string, on: boolean) => Promise<boolean>;
}) {
  const [name, setName] = useState('');
  const [colour, setColour] = useState(defaultColour);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  // Not autoFocus: that takes the focus before the window notes who opened it, so closing would not give it back to that button.
  const field = useRef<HTMLInputElement>(null);
  const close = (next: boolean) => {
    if (!next) {
      setName('');
      setColour(defaultColour);
      setOn(false);
    }
    onOpenChange(next);
  };
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const ok = await onCreate(trimmed, colour, on).catch(() => false);
    setBusy(false);
    if (ok) close(false);
  };
  const swatch = (c: RailColour) => c.hex;
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} initialFocus={field} className="gap-0 overflow-hidden! p-0 sm:max-w-sm">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{nameLabel}</DialogDescription>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // Opened from another form's window: the event would bubble to it through React.
            event.stopPropagation();
            void submit();
          }}
        >
          <div className="border-border flex items-center gap-3 border-b px-4 py-3.5">
            {colours.length > 0 ? (
              <span
                aria-hidden
                className={cn('size-3.5 shrink-0 rounded-full', colours.find((c) => c.value === colour)?.className)}
                style={{ backgroundColor: swatch(colours.find((c) => c.value === colour) ?? colours[0]) }}
              />
            ) : (
              <Bookmark aria-hidden className="text-primary size-4 shrink-0" />
            )}
            <input
              ref={field}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={maxLength}
              placeholder={nameLabel}
              aria-label={nameLabel}
              data-rail-create-name
              className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none!"
            />
          </div>
          {note && <p className="text-muted-foreground px-4 py-3 text-xs leading-4">{note}</p>}
          {colours.length > 0 && <div className="px-4 py-3">
            <p className="text-muted-foreground mb-2 text-xs font-semibold">{colourLabel}</p>
            <div role="radiogroup" aria-label={colourLabel} className="flex flex-wrap gap-2">
              {colours.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  role="radio"
                  aria-checked={colour === c.value}
                  aria-label={c.label}
                  title={c.label}
                  onClick={() => setColour(c.value)}
                  className={cn(
                    'inline-flex size-7 items-center justify-center rounded-full text-white transition-transform duration-150 hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2',
                    c.className,
                    colour === c.value && 'ring-foreground/25 ring-2 ring-offset-2 ring-offset-[var(--popover)]'
                  )}
                  style={{ backgroundColor: swatch(c) }}
                >
                  {colour === c.value && <Check className="size-3.5" strokeWidth={3} aria-hidden />}
                </button>
              ))}
            </div>
          </div>}
          {toggle && (
            <label className="border-border flex min-h-11 cursor-pointer items-center gap-3 border-t px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                {toggle.label}
                <span className="text-muted-foreground block text-xs">{toggle.hint}</span>
              </span>
              <Switch checked={on} onCheckedChange={setOn} aria-label={toggle.label} className="data-[unchecked]:bg-foreground/20" />
            </label>
          )}
          <div className="border-border flex items-center justify-end gap-2 border-t px-4 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => close(false)}>
              {cancelLabel}
            </Button>
            <Button type="submit" size="sm" disabled={!name.trim() || busy} data-rail-create-submit>
              {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
