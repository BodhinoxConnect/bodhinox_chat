"use client";

/**
 * Up to 3 text variants, one picked per comment (the comment trigger's public
 * replies and the "Reply to comment" step share it). Each variant is cut to
 * Instagram's comment length while typing. With IG_PUBLIC_REPLY_V2_ENABLED
 * (v3.3-a, `replyV2`): 5, and "Add @username". With it off a saved 4th, 5th or
 * @username variant stays, and the form says what that means.
 */

import { useRef } from "react";
import { AtSign, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { hasUsernameToken } from "@/lib/instagram/comment-matching";
import { addVariant, insertUsername, maxReplyVariants, removeVariant, setVariant } from "../nodes/ig-node-config";

export function IgReplyVariants({ id, variants, onChange, replyV2, keepOne = false, placeholder, labels }: {
  id: string;
  variants: string[];
  onChange: (next: string[]) => void;
  /** usePublicReplyV2Enabled(); null while it is not known, and then nothing is claimed. */
  replyV2: boolean | null;
  /** A comment-reply step keeps at least one variant. */
  keepOne?: boolean;
  placeholder?: string;
  labels: { add: string; remove: (n: number) => string; variant: (n: number) => string };
}) {
  const t = useTranslations("Flows.triggers.igComment");
  const boxes = useRef<(HTMLTextAreaElement | null)[]>([]);
  const max = maxReplyVariants(replyV2);
  const note = "text-muted-foreground text-[10px]";
  const warn = "text-xs text-amber-700 dark:text-amber-400";
  const addUsername = (i: number) => {
    const box = boxes.current[i];
    const next = insertUsername(variants[i], box?.selectionStart ?? variants[i].length, box?.selectionEnd ?? variants[i].length);
    if (!next) return;
    onChange(setVariant(variants, i, next.text));
    // After React has put the new text in: typing goes on behind the name.
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(next.caret, next.caret);
    });
  };
  return (
    <div className="flex flex-col gap-2">
      {variants.map((text, i) => {
        const named = hasUsernameToken(text);
        return (
        <div key={i} className="flex flex-col gap-1">
        <div className="flex items-start gap-2">
          <Textarea
            id={`${id}-${i}`}
            ref={(el) => { boxes.current[i] = el; }}
            aria-describedby={named && replyV2 !== null ? `${id}-${i}-username` : undefined}
            aria-label={labels.variant(i + 1)}
            value={text}
            rows={2}
            placeholder={placeholder}
            onChange={(e) => onChange(setVariant(variants, i, e.target.value))}
            className="bg-muted"
          />
          <Button type="button" variant="ghost" size="sm" aria-label={labels.remove(i + 1)}
            disabled={keepOne && variants.length <= 1}
            onClick={() => onChange(removeVariant(variants, i, keepOne))}
            className="text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300">
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
        {named && replyV2 !== null && (
          <p id={`${id}-${i}-username`} className={replyV2 ? note : warn}>{t(replyV2 ? "usernameHelp" : "usernameSkipped")}</p>
        )}
        {replyV2 === true && !named && (
          <Button type="button" variant="ghost" size="sm" className="text-primary self-start" aria-label={`${t("addUsername")}: ${labels.variant(i + 1)}`}
            disabled={insertUsername(text, text.length, text.length) === null} onClick={() => addUsername(i)}>
            <AtSign className="h-3.5 w-3.5" />{t("addUsername")}
          </Button>
        )}
        </div>
        );
      })}
      {replyV2 === false && variants.length > max && <p role="status" className={warn}>{t("tooManyPublicReplies", { max })}</p>}
      {variants.length < max && (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => onChange(addVariant(variants, max))}>
          <Plus className="me-1 h-3.5 w-3.5" />{labels.add}
        </Button>
      )}
    </div>
  );
}
