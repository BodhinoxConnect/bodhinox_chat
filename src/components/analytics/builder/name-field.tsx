'use client';

import { useRef, useState } from 'react';

import { Input } from '@/components/ui/input';

/** Names something in its own place: Enter or leaving the field keeps the name, Escape does not. */
export function NameField({ ref, label, name, onDone }: {
  ref?: React.Ref<HTMLInputElement>;
  label: string;
  name: string;
  /** Null keeps the old name; `back` returns the focus to the menu. */
  onDone: (name: string | null, back: boolean) => void;
}) {
  const [value, setValue] = useState(name);
  // Leaving the field after Enter or Escape is not a second answer.
  const done = useRef(false);
  const finish = (next: string | null, back: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(next, back);
  };
  return (
    <Input ref={ref} aria-label={label} value={value} maxLength={60} className="w-64 max-w-full"
      onChange={(e) => setValue(e.target.value)} onFocus={(e) => e.target.select()} onBlur={() => finish(value, false)}
      onKeyDown={(e) => {
        // Enter also picks a word while Hindi, Korean and others are typed.
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') finish(value, true);
        else if (e.key === 'Escape') finish(null, true);
      }} />
  );
}
