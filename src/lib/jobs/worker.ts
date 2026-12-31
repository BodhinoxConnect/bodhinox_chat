import { config } from 'dotenv'
config({ path: process.env.DATABASE_ENV_FILE || '.env.local', quiet: true })
import { getWorkerPrisma } from '@/lib/db/prisma'
import { runWorkerLoop } from './worker-loop'
import { createOpsAlerter } from '@/lib/ops/alerts'
import { assertEnvironmentAtBoot } from '@/lib/runtime/boot-guard'
import { reportUnusablePhonePush } from '@/lib/notifications/fcm'
import { flushErrorReports, initErrorReporting, reportError } from '@/lib/ops/error-report'

// SIGTERM/SIGINT: stop claiming, let the in-flight job finish within WORKER_DRAIN_MS (default 25 s),
// otherwise exit and let its lease expire so another worker reclaims it.
const controller = new AbortController()
process.on('SIGTERM', () => controller.abort())
process.on('SIGINT', () => controller.abort())

async function main() {
  // Off unless ERROR_TRACKING_ENABLED=true with an https ERROR_TRACKING_DSN (no sink, no handlers).
  // On, an uncaught exception first stops claiming new jobs (onFatal), then reports and exits 1.
  await initErrorReporting('worker', { onFatal: () => controller.abort() })
  await getWorkerPrisma().$queryRaw`SELECT 1`
  // Staging refuses to start unless its database is marked staging; production only stamps the marker.
  try { await assertEnvironmentAtBoot() } catch (error) { console.error('[boot] refused'); throw error }
  console.info('[worker] ready')
  await reportUnusablePhonePush()
  // Optional OPS_ALERT_WEBHOOK_URL; unset = no-op (no database read either).
  const alerts = createOpsAlerter()
  const result = await runWorkerLoop({ signal: controller.signal, afterSchedule: () => alerts.tick() })
  // A job still running past the drain bound: exit now, before disconnecting. pg-pool's end() waits
  // for checked-out clients, so awaiting $disconnect() here would hold the process past the bound.
  // The job's lease expires and another worker reclaims it.
  await flushErrorReports(2000)
  if (!result.drained) process.exit(0)
  await getWorkerPrisma().$disconnect()
}
main().catch((error) => {
  console.error('[worker] startup failed')
  reportError(error, { source: 'worker', jobType: 'startup' })
  return flushErrorReports(2000).finally(() => { process.exitCode = 1 })
})
