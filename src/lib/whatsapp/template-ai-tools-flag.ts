/** v3.1-e: Rewrite, category suggestion and structure check in the template editor. On only when exactly `true`; read at run time on web. */
export function templateAiToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEMPLATE_AI_TOOLS_ENABLED === 'true';
}
