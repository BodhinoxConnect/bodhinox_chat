"use client";

/**
 * Reusable field components shared across every per-node form.
 *
 * `NodeKeySelect` — picks a node from the flow's node list, rendered
 * with the source node's icon so the dropdown reads as
 * "destination = ◇ menu" rather than an opaque slug.
 *
 * `NextNodeRow` — wraps NodeKeySelect with a label; the most common
 * per-node form row ("after this node, advance to…").
 *
 * `TextRow` — wraps Input or Textarea behind a label. A multi-line row is
 * the message composer: a rounded box with a dark toolbar (emoji, variables
 * and a character count) docked on its lower edge.
 *
 * Lives in src/components/flows/forms/ so both the list view's
 * collapsed-card editor and the canvas view's side-panel editor
 * (introduced in this PR) mount the exact same form components.
 */

import { useId, useRef } from "react";
import { CornerDownRight, Plus, Smile } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { NODE_META, summarizeNode, type BuilderNode } from "../shared";
import { useOptionalFlowEditor } from "../flow-editor-state";
import { useTagNames } from "./use-pickers";
import { routableTargets } from "../nodes/ig-node-config";
import { insertAtCursor, VariablePicker } from "./variable-picker";
import { utf8Bytes } from "@/lib/instagram/graph-limits";

/** The publish check's error about one setting of a step, shown at that setting (shownInPlace leaves it out of the list). Warnings stay in the list. */
export function useFieldIssue(nodeKey: string, field: string): string | undefined {
  return useOptionalFlowEditor()?.issues?.find((i) => i.severity === "error" && i.node_key === nodeKey && i.field === field)?.message;
}

/** A setting's own error, under it. */
export function FieldError({ id, message }: { id: string; message: string | undefined }) {
  return message ? <p id={id} className="mt-1 text-xs text-destructive">{message}</p> : null;
}

/**
 * A06: "Use the contact's own time zone" on a pause and a condition. Offered while FLOW_STEP_OPTIONS_ENABLED is on, never on
 * website chat; a tick already set always shows, so it can be taken off.
 */
export function ContactTimeZoneField({ node, onChange }: { node: BuilderNode; onChange: (on: boolean) => void }) {
  const t = useTranslations("Flows.contactTimezone");
  const editor = useOptionalFlowEditor();
  const error = useFieldIssue(node.node_key, "contact_timezone");
  const on = node.config.contact_timezone === true;
  if (!on && !error && (editor?.stepOptions !== true || editor.channelScope === "webchat")) return null;
  const id = `contact-zone-${node.node_key}`;
  return (
    <div>
      <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-foreground pointer-coarse:min-h-11">
        <Checkbox checked={on} aria-invalid={error ? true : undefined} aria-describedby={`${error ? `${id}-error ` : ""}${id}-help`}
          onCheckedChange={(checked) => onChange(checked === true)} />
        {t("label")}
      </label>
      <FieldError id={`${id}-error`} message={error} />
      <p id={`${id}-help`} className="mt-1 text-xs text-muted-foreground">{t("help")}</p>
    </div>
  );
}

export function TextRow({
  label,
  value,
  onChange,
  rows = 1,
  variables,
  id: idProp,
  maxLength,
  bare = false,
  placeholder,
  bytes = false,
  error,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  /** Stage 5: the field takes placeholders; the variable picker lists these steps' variables. */
  variables?: { nodes: readonly BuilderNode[]; currentKey?: string };
  id?: string;
  /** The channel's limit for this text: the composer counts down to it (it does not cut the text). */
  maxLength?: number;
  /** Inside a message bubble: no box of its own and the label only for screen readers. */
  bare?: boolean;
  placeholder?: string;
  /** Count UTF-8 bytes against maxLength (Instagram's text limit is in bytes). */
  bytes?: boolean;
  /** One line only: what is wrong with this text, shown under it. */
  error?: string;
}) {
  const tc = useTranslations("Flows.builder.composer");
  const autoId = useId();
  const id = idProp ?? `text-${autoId}`;
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Inserts at the cursor (the field keeps its selection while the picker is open).
  const insert = (token: string) => {
    const el = ref.current;
    const next = insertAtCursor(value, el?.selectionStart, el?.selectionEnd, token);
    onChange(next.value);
    requestAnimationFrame(() => {
      if (!ref.current) return;
      ref.current.focus();
      ref.current.setSelectionRange(next.caret, next.caret);
    });
  };
  if (rows > 1) {
    const used = bytes ? utf8Bytes(value) : value.length;
    const left = maxLength === undefined ? null : maxLength - used;
    const counted = left === null ? tc("characters", { count: used }) : tc(bytes ? "bytesLeft" : "charactersLeft", { count: left });
    return (
      <div>
        <label htmlFor={id} className={bare ? "sr-only" : "mb-1 block text-xs text-muted-foreground"}>{label}</label>
        <div className={cn("group relative", !bare && "rounded-[15px] bg-muted transition-shadow focus-within:ring-2 focus-within:ring-primary/40")} data-composer="">
          <Textarea
            id={id}
            ref={ref}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            rows={rows}
            placeholder={placeholder}
            aria-describedby={`${id}-count`}
            // studio.css paints every textarea as a card; the composer's box (or bubble) shows through instead.
            style={{ backgroundColor: "transparent", boxShadow: "none" }}
            className="min-h-[4.5rem] resize-none border-0 bg-transparent px-3.5 pb-8 pt-2.5 text-sm shadow-none focus-visible:ring-0"
          />
          {/* Dims while the box is idle; never hidden, so a popover keeps its anchor. */}
          <div className="absolute bottom-1.5 right-1.5 flex h-6 items-center divide-x divide-white/15 overflow-hidden rounded-md bg-[#292929] text-white opacity-70 shadow-sm transition-opacity group-focus-within:opacity-100 group-hover:opacity-100" data-testid="composer-toolbar">
            <EmojiPicker label={tc("emoji")} onInsert={insert} />
            {variables && (
              <VariablePicker id={`${id}-vars`} nodes={variables.nodes} currentKey={variables.currentKey} onInsert={insert}
                triggerClassName="inline-flex h-6 items-center px-1.5 text-white/90 transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-primary" />
            )}
            <span id={`${id}-count`} title={counted} className={cn("px-1.5 text-[11px] tabular-nums", left !== null && left < 0 && "text-red-300")}>
              <span aria-hidden>{left ?? used}</span>
              <span className="sr-only">{counted}</span>
            </span>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-xs text-muted-foreground">{label}</label>
        {variables && <VariablePicker id={`${id}-vars`} nodes={variables.nodes} currentKey={variables.currentKey} onInsert={insert} />}
      </div>
      <Input
        id={id}
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className="bg-muted"
      />
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

/** Common emoji, in the order people reach for them in business chats. */
export const COMPOSER_EMOJI = [
  "👋", "😊", "😀", "😍", "🤩", "🥳", "🙏", "👍", "👏", "🙌", "💪", "🔥",
  "✨", "🎉", "🎁", "❤️", "💙", "✅", "❌", "⭐", "📅", "⏰", "📍", "📞",
  "💬", "📩", "🛒", "🛍️", "💰", "💳", "🚚", "👉",
] as const;

/** The composer's emoji button: a small grid inserted at the cursor. */
function EmojiPicker({ label, onInsert }: { label: string; onInsert: (emoji: string) => void }) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        title={label}
        // Keep the text field's selection so the emoji lands at the cursor.
        onMouseDown={(e) => e.preventDefault()}
        className="inline-flex h-6 items-center px-1.5 text-white/90 transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-primary"
      >
        <Smile className="size-4" />
      </PopoverTrigger>
      <PopoverContent align="end" className="soft-fields w-64 rounded-2xl p-2">
        <div className="grid grid-cols-8 gap-0.5" role="group" aria-label={label}>
          {COMPOSER_EMOJI.map((emoji) => (
            <button key={emoji} type="button" onClick={() => onInsert(emoji)} aria-label={emoji}
              className="flex h-7 w-7 items-center justify-center rounded text-lg transition-colors hover:bg-muted">
              {emoji}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * "Then -> [step]": where a step (or one of its buttons) goes next, as one
 * line under it. Empty means the flow ends here (or, for a button, that it
 * still needs a next step: `emptyLabel`).
 */
export function NextNodeRow({
  value,
  allNodes,
  currentKey,
  onChange,
  label,
  emptyLabel,
}: {
  value: string;
  allNodes: BuilderNode[];
  currentKey: string;
  onChange: (v: string) => void;
  label: string;
  emptyLabel?: string;
}) {
  const t = useTranslations("Flows.builder.form");
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-then-row="">
      <label htmlFor={id} className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <CornerDownRight aria-hidden className="size-3.5" />{label}
      </label>
      <NodeKeySelect
        id={id}
        value={value || null}
        nodes={allNodes}
        excludeKey={currentKey}
        onChange={(v) => onChange(v ?? "")}
        emptyLabel={emptyLabel ?? t("endHere")}
        // Beside a long label the select drops to its own line rather than cutting its text.
        className="min-w-[11rem] flex-1"
      />
    </div>
  );
}

/** A step as people read it: its kind and what it says ("Send message · Thanks for asking!"). */
export function useStepName(): (node: BuilderNode) => string {
  const tNodes = useTranslations("Flows.builder.nodes");
  const tSummary = useTranslations("Flows.summary");
  const tagNames = useTagNames();
  return (node) => {
    const label = tNodes(`${node.node_type}.label`);
    const summary = summarizeNode(node, tSummary, tagNames);
    return summary ? `${label} · ${summary.length > 40 ? summary.slice(0, 39) + "…" : summary}` : label;
  };
}

/** Steps the "Then" picker can create on the spot and link. */
const QUICK_NEW = [
  { value: "__new__send_message", type: "send_message", key: "newMessage" },
  { value: "__new__collect_input", type: "collect_input", key: "newQuestion" },
] as const;

export function NodeKeySelect({
  value,
  nodes,
  excludeKey,
  onChange,
  placeholder,
  className,
  entry = false,
  id,
  emptyLabel,
}: {
  value: string | null;
  nodes: BuilderNode[];
  excludeKey?: string;
  onChange: (v: string | null) => void;
  placeholder?: string;
  className?: string;
  /** Picks the flow's first step rather than a step to route to (any step may be first). */
  entry?: boolean;
  id?: string;
  /** What "nothing picked" reads as ("End here", "Choose what happens next"). */
  emptyLabel?: string;
}) {
  const t = useTranslations("Flows.builder.form");
  const name = useStepName();
  const editor = useOptionalFlowEditor();
  // A "next step" leads into a private reply only from a step allowed before it (routableTargets).
  const options = (entry ? nodes : routableTargets(nodes, value, excludeKey)).filter((n) => n.node_key !== excludeKey);
  // "New message" / "Ask a question": make the step and link it in one pick (inside the editor only).
  const quick = !entry && editor ? QUICK_NEW.filter((q) => editor.nodeTypes.includes(q.type)) : [];
  const empty = emptyLabel ?? placeholder ?? t("none");
  const current = value ? nodes.find((n) => n.node_key === value) : undefined;
  return (
    <Select
      value={value ?? "__none__"}
      onValueChange={(v) => {
        const make = quick.find((q) => q.value === v);
        if (make && editor) onChange(editor.addNode(make.type));
        else onChange(v === "__none__" ? null : v);
      }}
    >
      <SelectTrigger id={id} data-empty={value ? undefined : ""} className={cn("bg-muted", !value && emptyLabel && "text-muted-foreground", className)}>
        {/* Named, not the raw "__none__" sentinel or a step key. */}
        <SelectValue placeholder={empty}>{current ? name(current) : value ?? empty}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {quick.map((q) => (
          <SelectItem key={q.value} value={q.value}>
            <span className="inline-flex items-center gap-1.5 font-medium text-primary"><Plus className="h-3 w-3" />{t(q.key)}</span>
          </SelectItem>
        ))}
        <SelectItem value="__none__">{empty}</SelectItem>
        {options.map((n) => {
          const Icon = NODE_META[n.node_type].icon;
          return (
            <SelectItem key={n.node_key} value={n.node_key}>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Icon className={cn("h-3 w-3 shrink-0", NODE_META[n.node_type].color)} />
                <span className="min-w-0">{name(n)}</span>
              </span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
