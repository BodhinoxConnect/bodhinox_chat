"use client";

import { useState, type ReactNode } from "react";
import { CornerUpLeft, Copy, EyeOff, ListTodo, SmilePlus, Ticket } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { Message } from "@/types";
import { isDeletedMessage } from "@/lib/inbox/deleted-message";
import { useTranslations } from "next-intl";

// WhatsApp's own quick-reaction bar starts with these six. Picking the same
// set keeps the affordance familiar without pulling in a 300KB emoji library.
const QUICK_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

interface MessageActionsProps {
  message: Message;
  /** Omitted when there is no composer to reply from (a blocked contact). */
  onReply?: () => void;
  /** Omitted: no react button (website chat has no reactions, v1.2-w3). */
  onReact?: (emoji: string) => void;
  /** Omitted while tasks on leads are off or the member cannot write (v1.3-i). Never given the message's text. */
  onCreateTask?: () => void;
  /** Omitted while customer tickets are off or the member cannot write (v2.2-d). Never given the message's text. */
  onCreateTicket?: () => void;
  /** v2.4-j: given only while HIDE_MESSAGE_ENABLED is on and the member can write. Opens the confirm dialog. */
  onHide?: () => void;
  children: ReactNode;
  /** The reactions this channel accepts (Instagram: the heart only). */
  emojis?: readonly string[];
}

/**
 * Hover/long-press toolbar wrapper around a `<MessageBubble>`. The bubble
 * itself stays a pure presenter — this component owns the action surface so
 * the bubble's render path is unaffected when the toolbar isn't visible.
 */
export function MessageActions({
  message,
  onReply,
  onReact,
  onCreateTask,
  onCreateTicket,
  onHide,
  children,
  emojis = QUICK_EMOJIS,
}: MessageActionsProps) {
  const t = useTranslations("Inbox.actions");
  const tTickets = useTranslations("CustomerTickets");

  // Touch devices have no hover. Long-press fires `contextmenu`; we capture
  // it, suppress the native menu, and pin the toolbar open until the user
  // interacts elsewhere.
  const [touchOpen, setTouchOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const isAgent =
    message.sender_type === "agent" || message.sender_type === "bot";

  // A deleted message has nothing to reply to, react to or copy; only the row alignment stays.
  if (isDeletedMessage(message))
    return (
      <div className={cn("flex w-full", isAgent ? "justify-end" : "justify-start")}>
        <div className="relative min-w-0 max-w-[85%] @xl:max-w-[min(65%,40rem)]">{children}</div>
      </div>
    );

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setTouchOpen(true);
  };

  const handleCopy = async () => {
    const text = message.content_text ?? "";
    if (!text) {
      toast.error(t("nothingToCopy"));
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
    setTouchOpen(false);
  };

  const handlePickEmoji = (emoji: string) => {
    onReact?.(emoji);
    setPickerOpen(false);
    setTouchOpen(false);
  };

  const handleReply = () => {
    onReply?.();
    setTouchOpen(false);
  };

  // Row alignment lives here (not in MessageBubble) so the `group/actions`
  // hover region matches the bubble and its buttons, not the whole row.
  // WhatsApp Web style: round reply and react buttons sit beside the bubble on
  // the side facing the middle of the chat, shown on hover, focus or long-press.
  const reactButton = onReact ? (
    <Popover key="react" open={pickerOpen} onOpenChange={setPickerOpen}>
      <PopoverTrigger className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={t("react")} title={t("react")}>
        <SmilePlus className="size-4" />
      </PopoverTrigger>
      <PopoverContent className="flex w-auto flex-row gap-1 rounded-full p-1.5" sideOffset={6}>
        {emojis.map((e) => (
          <button
            key={e}
            type="button"
            onClick={() => handlePickEmoji(e)}
            className="flex h-8 w-8 items-center justify-center rounded-full text-lg leading-none transition-transform hover:scale-125 hover:bg-muted"
            aria-label={t("reactWith", { emoji: e })}
          >
            {e}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  ) : null;
  const replyButton = onReply ? (
    <button key="reply" type="button" onClick={handleReply} className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={t("reply")} title={t("reply")}>
      <CornerUpLeft className="size-4 rtl:-scale-x-100" />
    </button>
  ) : null;
  const copyButton = (
    <button key="copy" type="button" onClick={handleCopy} className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={t("copyText")} title={t("copyText")}>
      <Copy className="size-3.5" />
    </button>
  );
  const taskButton = onCreateTask ? (
    <button key="task" type="button" onClick={() => { setTouchOpen(false); onCreateTask(); }} className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={t("createTask")} title={t("createTask")}>
      <ListTodo className="size-3.5" />
    </button>
  ) : null;
  const ticketButton = onCreateTicket ? (
    <button key="ticket" type="button" onClick={() => { setTouchOpen(false); onCreateTicket(); }} className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={tTickets("createFromMessage")} title={tTickets("createFromMessage")}>
      <Ticket className="size-3.5" />
    </button>
  ) : null;
  const hideButton = onHide ? (
    <button key="hide" type="button" onClick={() => { setTouchOpen(false); onHide(); }} className={"grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.07] text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-black/[0.12] hover:text-foreground active:scale-90 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/10 dark:hover:bg-white/15 pointer-coarse:size-9"} aria-label={t("hide")} title={t("hide")}>
      <EyeOff className="size-3.5" />
    </button>
  ) : null;
  // Reply sits nearest the bubble, then react, then copy, then create task, then create ticket, then hide.
  const buttons = [replyButton, reactButton, copyButton, taskButton, ticketButton, hideButton];

  return (
    <div
      className={cn("flex w-full", isAgent ? "justify-end" : "justify-start")}
      onContextMenu={handleContextMenu}
      onBlur={() => setTouchOpen(false)}
    >
      {/* `min-w-0` lets the bubble respect the width cap instead of a long
       *  quote or unbroken URL pushing the row past 100% (issue #165). */}
      {/* The buttons hang outside the bubble (absolute), so they never take width from it. A wide
       *  thread shows them beside it (their padding bridges the gap, so the pointer can reach them);
       *  a narrow one has no room there, so they sit as a small bar on the bubble's top edge. */}
      <div className="group/actions relative min-w-0 max-w-[85%] @xl:max-w-[min(65%,40rem)]">
        {children}
        <div
          data-touch-open={touchOpen || pickerOpen ? "true" : undefined}
          className={cn(
            "absolute bottom-full z-10 flex translate-y-2 items-center gap-1 rounded-full border border-border bg-popover p-0.5 shadow-md transition-opacity duration-150",
            "@xl:top-0 @xl:bottom-5 @xl:translate-y-0 @xl:rounded-none @xl:border-0 @xl:bg-transparent @xl:p-0 @xl:shadow-none",
            isAgent ? "end-0 @xl:end-full @xl:pe-1.5" : "start-0 @xl:start-full @xl:ps-1.5",
            "pointer-events-none opacity-0 group-hover/actions:pointer-events-auto group-hover/actions:opacity-100 group-focus-within/actions:pointer-events-auto group-focus-within/actions:opacity-100 data-[touch-open=true]:pointer-events-auto data-[touch-open=true]:opacity-100",
            isAgent && "flex-row-reverse",
          )}
        >
          {buttons}
        </div>
      </div>
    </div>
  );
}
