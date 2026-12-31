'use client';

// v3.4-b: "AI may remove this tag" and when, in the window that edits a tag. Admins and owners, while AI_CONTACT_DETAILS_V2_ENABLED is on.
import { useTranslations } from 'next-intl';

import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

export const AI_REMOVE_WHEN_MAX = 160;
export interface AiRemoveDraft { on: boolean; when: string }

/** What is saved, both together as the server wants them; null when it is ticked without a "when". */
export function aiRemovePatch({ on, when }: AiRemoveDraft): { ai_may_remove: boolean; ai_remove_when: string | null } | null {
  const text = when.trim();
  if (on && !text) return null;
  return { ai_may_remove: on, ai_remove_when: on ? text : null };
}

export function TagAiFields({ value, disabled, missing, onChange }: {
  value: AiRemoveDraft;
  disabled: boolean;
  /** Save was pressed without a "when". */
  missing: boolean;
  onChange: (value: AiRemoveDraft) => void;
}) {
  const t = useTranslations('Settings.tagsAndFields');
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2.5">
        <Checkbox id="tag-ai-remove" className="mt-0.5" checked={value.on} disabled={disabled} aria-describedby="tag-ai-remove-help"
          onCheckedChange={(on) => onChange({ ...value, on: on === true })} />
        <div className="min-w-0 space-y-1">
          <Label htmlFor="tag-ai-remove">{t('aiMayRemove')}</Label>
          <p id="tag-ai-remove-help" className="text-footnote text-muted-foreground">{t('aiMayRemoveHelp')}</p>
        </div>
      </div>
      {value.on && (
        <div className="space-y-1.5">
          <Label htmlFor="tag-ai-when">{t('aiWhen')}</Label>
          {/* Grows with the text, so all of it can be read; still one line for the server. */}
          <Textarea id="tag-ai-when" rows={2} dir="auto" value={value.when} maxLength={AI_REMOVE_WHEN_MAX} disabled={disabled} required
            placeholder={t('aiWhenPlaceholder')} aria-invalid={missing || undefined} aria-describedby={missing ? 'tag-ai-when-error' : undefined}
            onChange={(e) => onChange({ ...value, when: e.target.value.replace(/[\r\n]+/g, ' ') })} />
          {missing && <p id="tag-ai-when-error" role="alert" className="text-footnote font-medium text-destructive">{t('aiWhenRequired')}</p>}
        </div>
      )}
    </div>
  );
}
