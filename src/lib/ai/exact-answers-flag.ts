// The exact answers switch (ie-h): AI_EXACT_ANSWERS_ENABLED=true on the worker, then on web. Off (unset or anything
// else) the worker never reads the pairs, the API does not save them and the UI shows nothing. Server only.
export function aiExactAnswersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_EXACT_ANSWERS_ENABLED === 'true';
}
