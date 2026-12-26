'use client';

// A01 (215): WhatsApp's *bold*, _italic_, ~strikethrough~ and `code` as React elements, never HTML. Outside a
// <WhatsAppFormatting value> (the switch off, Instagram, the website chat) the text comes back exactly as given.
import { createContext, memo, useContext, type ReactNode } from 'react';
import { parseWhatsAppText, type TextPart } from '@/lib/inbox/text-format';

const Formatting = createContext(false);
export const WhatsAppFormatting = Formatting.Provider;

const CODE = 'rounded bg-current/10 px-1 font-mono text-[0.92em]';

function render(parts: TextPart[], inline = false): ReactNode {
  return parts.map((part, index) => {
    switch (part.type) {
      case 'text':
        return part.text;
      case 'bold':
        return <strong key={index} className="font-semibold">{render(part.children)}</strong>;
      case 'italic':
        return <em key={index}>{render(part.children)}</em>;
      case 'strike':
        return <s key={index}>{render(part.children)}</s>;
      case 'code':
        return <code key={index} className={CODE}>{part.text}</code>;
      case 'codeblock':
        if (inline) return <code key={index} className={CODE}>{part.text}</code>;
        // Inside a <p>, so an inline element shown as a block.
        return <code key={index} className="my-1 block rounded-md bg-current/10 px-2 py-1 font-mono text-[0.92em] break-words whitespace-pre-wrap">{part.text}</code>;
    }
  });
}

/**
 * Memoised: a message is parsed again only when its text changes, not on every render of the thread. `inline`: for a line
 * that must stay one line (the chat list's previews), so a code block is no block of its own.
 */
export const FormattedText = memo(function FormattedText({ text, inline }: { text: string | null | undefined; inline?: boolean }) {
  const on = useContext(Formatting);
  if (!on || !text) return text ?? null;
  return render(parseWhatsAppText(text), inline);
});
