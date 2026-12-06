/**
 * AI reply text made fit for a chat app. Models write markdown (`**bold**`,
 * `# headings`, `[label](url)`), which WhatsApp shows as stray symbols, and
 * free models sometimes write the same answer twice in one message.
 */

/** "A A" or "A\n\nA": the same answer twice in a row becomes one. */
export function dedupeRepeatedReply(text: string): string {
  const t = text.trim()
  for (let i = 1; i < t.length - 1; i++) {
    if (!/\s/.test(t[i]) || /\s/.test(t[i - 1])) continue
    const first = t.slice(0, i).trimEnd()
    if (first.length * 2 > t.length) break
    if (first.length >= 8 && first === t.slice(i).trim()) return first
  }
  return t
}

/** WhatsApp formatting: single `*` bold, `_` italic, `~` strike; no headings or markdown links. */
export function toWhatsAppText(text: string): string {
  return dedupeRepeatedReply(text)
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_m, heading: string) => `*${heading.replace(/[*_]/g, '').trim()}*`)
    .replace(/\*\*([^*\n]+?)\*\*/g, '*$1*')
    .replace(/__([^_\n]+?)__/g, '_$1_')
    .replace(/~~([^~\n]+?)~~/g, '~$1~')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1: $2')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Instagram formatting: Instagram DMs show no formatting at all, so markdown
 * marks are removed (not converted) and links become "label: url".
 */
export function toInstagramText(text: string): string {
  return dedupeRepeatedReply(text)
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1: $2')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
