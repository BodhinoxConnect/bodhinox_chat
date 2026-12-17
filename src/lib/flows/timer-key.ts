// The dedupe key of a run's flow.timer job (engine/control.ts), in its own file so code outside the engine can name it.
export type TimerKind = "delay" | "timeout";

export function timerKey(runId: string, seq: number, kind: TimerKind, nodeKey: string): string {
  return `flow-timer:${runId}:${seq}:${kind}:${nodeKey}`;
}
