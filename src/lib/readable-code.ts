/** "flows.dry_run" -> "Flows dry run": an event code in words for people. Keep the exact code in a title for developers. */
export function readableCode(code: string): string {
  const words = code.replace(/[._]+/g, " ").trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}
