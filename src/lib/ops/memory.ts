import { getHeapStatistics } from 'node:v8';

/**
 * Process memory for the deep health check (v1.1-b). pct is the larger of the V8 heap use against
 * its limit (NODE_MAX_OLD_SPACE_MB / Node's default) and the resident size against the container
 * limit (MEMORY_LIMIT_MB, else process.constrainedMemory(); none on an unconstrained host).
 */
export interface MemorySnapshot { rssMb: number; heapUsedMb: number; heapLimitMb: number; limitMb: number | null; pct: number }

const MB = 1024 * 1024;
const toMb = (bytes: number) => Math.round(bytes / MB);

export function memoryLimitBytes(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.MEMORY_LIMIT_MB?.trim();
  if (raw && /^\d{1,7}$/.test(raw)) {
    const mb = Number(raw);
    if (mb >= 64 && mb <= 1_048_576) return mb * MB;
  }
  const constrained = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
  return constrained > 0 && constrained < 2 ** 40 ? constrained : null;
}

export interface MemoryDeps {
  usage?: () => { rss: number; heapUsed: number };
  heapLimit?: () => number;
}

export function memorySnapshot(env: Record<string, string | undefined> = process.env, deps: MemoryDeps = {}): MemorySnapshot {
  const { rss, heapUsed } = (deps.usage ?? (() => process.memoryUsage()))();
  const heapLimit = (deps.heapLimit ?? (() => getHeapStatistics().heap_size_limit))();
  const limit = memoryLimitBytes(env);
  const ratio = Math.max(heapLimit > 0 ? heapUsed / heapLimit : 0, limit ? rss / limit : 0);
  return { rssMb: toMb(rss), heapUsedMb: toMb(heapUsed), heapLimitMb: toMb(heapLimit), limitMb: limit ? toMb(limit) : null, pct: Math.round(100 * ratio) };
}

/** MEMORY_DEGRADED_PCT: 50..99, default 85. */
export function memoryDegradedPct(env: Record<string, string | undefined> = process.env): number {
  const raw = env.MEMORY_DEGRADED_PCT?.trim();
  const value = raw && /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  return value >= 50 && value <= 99 ? value : 85;
}
