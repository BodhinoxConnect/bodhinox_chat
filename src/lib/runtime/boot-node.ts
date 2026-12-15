import { assertEnvironmentAtBoot } from './boot-guard';

/**
 * Web server boot (src/instrumentation.ts, Node runtime only): staging refuses to serve unless its
 * database is marked staging; production only stamps the marker and never stops here.
 */
export async function registerBootGuard(): Promise<void> {
  try {
    await assertEnvironmentAtBoot();
  } catch {
    console.error('[boot] refused');
    process.exit(1);
  }
}
