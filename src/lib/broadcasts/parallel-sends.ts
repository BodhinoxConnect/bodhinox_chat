/**
 * Several messages of one campaign pass under way at once (backlog 81). Free: Meta's own limit per number is far higher than ours.
 *
 * CAMPAIGN_PARALLEL_SENDS (worker): how many, a whole number; more than MAX_PARALLEL_SENDS counts as that. Unset, 1 or anything
 * else = off: one message after another, as before. The checks and limits stay in one line, person after person, and the rate per
 * number (send-pacing) stays the same; only the call to Meta and saving its answer run side by side (deliverBroadcast).
 *
 * A pass uses as many database connections as it has messages under way, because a person is checked only when a place is free.
 * The connections the worker's slots do not need are shared by the bulk slots, each of which can run a campaign: with a small
 * DB_POOL_SIZE it stays at one. For 5 with the default slots the pool must be 17: 9 + 2 x 4.
 */
import { laneSlots, workerConnections, type LaneSlots } from '@/lib/jobs/lanes';

export const MAX_PARALLEL_SENDS = 10;

/** What the variable asks for, 1 to MAX_PARALLEL_SENDS. */
export function wantedParallelSends(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CAMPAIGN_PARALLEL_SENDS?.trim() ?? '';
  return /^[1-9]\d{0,3}$/.test(raw) ? Math.min(Number(raw), MAX_PARALLEL_SENDS) : 1;
}

/** What one campaign pass may use: what is asked for, as far as the worker's connections go. */
export function parallelSends(env: Record<string, string | undefined> = process.env): number {
  const wanted = wantedParallelSends(env);
  if (wanted === 1) return 1;
  // One lane takes every job, so one pass at most, and a conversation's job holds a second connection.
  const slots: LaneSlots = env.WORKER_CONCURRENCY?.trim() === '1' ? { inbound: 1, timers: 0, bulk: 0 } : laneSlots(env);
  const free = Number(env.DB_POOL_SIZE || '10') - workerConnections(slots);
  return free > 0 ? Math.min(wanted, 1 + Math.floor(free / Math.max(1, slots.bulk))) : 1;
}

/** Why a pass ends, as far as this file has to know: what the caller does with the campaign then. */
interface PassEnd { throttled: boolean; halted?: unknown }

/**
 * The sends of one pass that are under way. Once one of them ends the pass (Meta says too fast, or stops the campaign) or fails,
 * nothing new may start (`over`); those under way still finish and are saved.
 */
export class SendsUnderWay<End extends PassEnd> {
  private readonly open = new Set<{ position: number; who: readonly string[]; done: Promise<void> }>();
  private readonly ends: { position: number; end: End }[] = [];
  private failure: { error: unknown } | null = null;

  constructor(readonly places: number) {}

  get over(): boolean { return this.failure !== null || this.ends.length > 0; }

  /** `position`: the person's place in the pass. `who`: their contact and phone numbers. `send` answers with a reason to end the pass, or nothing. */
  start(position: number, who: readonly string[], send: () => Promise<End | undefined>): void {
    const one = { position, who, done: Promise.resolve() };
    one.done = send().then((end) => { if (end) this.ends.push({ position, end }); }, (error: unknown) => { this.failure ??= { error }; })
      .then(() => { this.open.delete(one); });
    this.open.add(one);
  }

  /** Waits until a place is free and nothing is under way to this person (the same phone can be in the audience twice). */
  async placeFor(who: readonly string[]): Promise<void> {
    while (this.open.size >= this.places || [...this.open].some((one) => one.who.some((name) => who.includes(name))))
      await Promise.race([...this.open].map((one) => one.done));
  }

  /** Waits until everyone before this place has their answer saved. */
  async earlier(position: number): Promise<void> {
    await Promise.all([...this.open].filter((one) => one.position < position).map((one) => one.done));
  }

  async finished(): Promise<void> {
    await Promise.all([...this.open].map((one) => one.done));
  }

  /**
   * How the pass ends once everything under way is saved. An error first; then what stops the campaign for everyone, so that it is
   * not tried again at once; then the first person's reason; then `own`, the reason of the checks.
   */
  async end(own: End): Promise<End> {
    await this.finished();
    if (this.failure) throw this.failure.error;
    const ends = [...this.ends.sort((a, b) => a.position - b.position).map((one) => one.end), own];
    return ends.find((end) => end.halted) ?? ends[0];
  }
}
