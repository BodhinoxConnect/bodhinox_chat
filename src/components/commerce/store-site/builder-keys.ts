/** The builder's keys as this computer names them: one list for the shortcuts window and the empty settings panel. */

export const isMac = (): boolean => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** A key press written for this computer: "Mod" is Command on a Mac and Ctrl elsewhere, "Del" is the Delete key above Return on a Mac. */
export function keyText(keys: string, mac = isMac()): string {
  const names: Record<string, string> = mac ? { Mod: "⌘", Shift: "⇧", Del: "⌫" } : { Mod: "Ctrl" };
  return keys.split(" ").map((key) => names[key] ?? key).join(" ");
}

export type ShortcutLabel =
  | "find" | "shortcuts" | "undo" | "redo" | "save" | "hidePanels" | "copy" | "paste" | "duplicate" | "remove" | "stepOut" | "menu" | "keepWords" | "dropWords" | "move";

/** `keys`: each a way to do it. Every one is handled in theme-editor.tsx, the canvas menu, the typing on the canvas or the drag handles. */
export const shortcutGroups = (mac = isMac()): { id: "general" | "selected" | "typing"; rows: { keys: string[]; label: ShortcutLabel }[] }[] => [
  { id: "general", rows: [
    { keys: ["Mod K"], label: "find" }, { keys: ["?"], label: "shortcuts" }, { keys: ["Mod Z"], label: "undo" },
    { keys: mac ? ["Shift Mod Z"] : ["Ctrl Y", "Ctrl Shift Z"], label: "redo" }, { keys: ["Mod S"], label: "save" }, { keys: ["Mod \\"], label: "hidePanels" },
  ] },
  { id: "selected", rows: [
    { keys: ["Mod C"], label: "copy" }, { keys: ["Mod V"], label: "paste" }, { keys: ["Mod D"], label: "duplicate" }, { keys: ["Del"], label: "remove" },
    { keys: ["Esc"], label: "stepOut" }, { keys: mac ? ["Shift F10"] : ["Shift F10", "Menu"], label: "menu" }, { keys: ["Space"], label: "move" },
  ] },
  { id: "typing", rows: [{ keys: ["Enter", "Mod Enter"], label: "keepWords" }, { keys: ["Esc"], label: "dropWords" }] },
];
