"use client";

// P4 UI preview (System B): Hindi and Indian languages shown in the language pickers (Profile and
// Workspace) as disabled "Preview" items; they cannot be chosen. System A must wire: add the codes
// to APP_LOCALES in src/lib/i18n/locales.ts, add messages/<code>.json catalogues and the
// SettingsRedesign.languages names, then drop these items.

import { useTranslations } from "next-intl";

import { SelectItem } from "@/components/ui/select";
import { PreviewPill } from "@/components/preview/preview-kit";

// P4 UI preview: not real locales yet (kept out of APP_LOCALES on purpose).
const PREVIEW_LANGUAGES = ["hi", "ta", "te", "mr", "bn", "kn"] as const;

/** Disabled language items for a Select; the value prefix keeps them apart from real locales. */
export function PreviewLanguageItems({ exclude = [] }: { exclude?: readonly string[] }) {
  const t = useTranslations("P4Preview.integrations");
  return (
    <>
      {PREVIEW_LANGUAGES.filter((code) => !exclude.includes(code)).map((code) => (
        <SelectItem key={code} value={`preview-${code}`} disabled>
          <span className="truncate">{t(`languages.${code}`)}</span>
          <PreviewPill />
        </SelectItem>
      ))}
    </>
  );
}
