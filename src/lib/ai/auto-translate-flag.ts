// v3.4-c: automatic translation of incoming messages. AI_AUTO_TRANSLATE_ENABLED=true (exactly) on worker and web, the worker first.
// Off, nothing is queued, a queued job ends without a model call, stored translations are hidden, the settings are not offered, and
// chat summaries keep their old language rule. No imports, so any module can use it; the screens learn it from the server (there is
// no NEXT_PUBLIC twin).
export function autoTranslateEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_AUTO_TRANSLATE_ENABLED === 'true';
}
