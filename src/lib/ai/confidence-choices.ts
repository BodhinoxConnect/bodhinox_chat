// The three confidence choices shown instead of a 0..1 slider. Client-safe.
// A keyword-only knowledge match scores about 0.7 at best (./confidence.ts),
// so higher thresholds would throw away correct answers.

export const CONFIDENCE_CHOICES = [
  { key: 'answer_more', value: 0.35 },
  { key: 'balanced', value: 0.5 },
  { key: 'only_when_sure', value: 0.65 },
] as const

export type ConfidenceChoice = (typeof CONFIDENCE_CHOICES)[number]['key']

/** The default threshold for new agents (agent-profile.ts DEFAULT_HANDOFF_RULES). */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.35

/** The choice shown for a saved threshold: the nearest one (ties go to the lower), NaN as the default. */
export function confidenceChoiceFor(threshold: number): ConfidenceChoice {
  const n = Number.isFinite(threshold) ? threshold : DEFAULT_CONFIDENCE_THRESHOLD
  let best: (typeof CONFIDENCE_CHOICES)[number] = CONFIDENCE_CHOICES[0]
  for (const choice of CONFIDENCE_CHOICES) {
    if (Math.abs(choice.value - n) < Math.abs(best.value - n) - 1e-9) best = choice
  }
  return best.key
}

/** The threshold a choice saves. */
export function confidenceChoiceValue(choice: ConfidenceChoice): number {
  return CONFIDENCE_CHOICES.find((c) => c.key === choice)?.value ?? DEFAULT_CONFIDENCE_THRESHOLD
}

/** A saved threshold kept as it is (0..1), NaN as the default: shown as its nearest choice, never rewritten until a choice is picked. */
export const storedConfidenceThreshold = (n: number) =>
  Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_CONFIDENCE_THRESHOLD
