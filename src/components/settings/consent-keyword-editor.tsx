'use client';

// The word-chip editor for a workspace's own opt-out / opt-in words, shared by the Instagram subscription
// page and Settings › Channels › WhatsApp. Words are trimmed and lowercased as they are stored.

import { useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { STAGE5_LIMITS } from '@/types';

export function KeywordEditor({ id, label, words, builtInText, helpText, disabled, onChange }: {
  id: string; label: string; words: string[]; builtInText: string; helpText?: string; disabled: boolean; onChange: (words: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const word = draft.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!word || word.length > STAGE5_LIMITS.consentKeywordChars || words.includes(word)
      || words.length >= STAGE5_LIMITS.consentKeywords) return;
    onChange([...words, word]);
    setDraft('');
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); add(); }
  };
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <p className="text-muted-foreground text-xs">{builtInText}</p>
      <div className="flex flex-wrap gap-1.5" aria-live="polite">
        {words.map((word) => (
          <Badge key={word} variant="secondary" className="h-auto min-h-6 gap-1 overflow-visible whitespace-normal py-1">
            {word}
            {!disabled && (
              <button type="button" aria-label={`${label}: ${word}`}
                className="hover:text-foreground relative after:absolute after:-inset-3.5 after:content-['']"
                onClick={() => onChange(words.filter((w) => w !== word))}>
                <X className="size-3" aria-hidden />
              </button>
            )}
          </Badge>
        ))}
      </div>
      {!disabled && (
        <Input id={id} value={draft} maxLength={STAGE5_LIMITS.consentKeywordChars} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey} onBlur={add} disabled={words.length >= STAGE5_LIMITS.consentKeywords} />
      )}
      {helpText && <p className="text-muted-foreground text-xs">{helpText}</p>}
    </div>
  );
}
