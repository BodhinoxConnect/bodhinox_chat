import { isStaging } from './app-env';
import { assertEnvironmentAtBoot } from './boot-guard';

/**
 * Web server boot (src/instrumentation.ts, Node runtime only): staging refuses to serve unless its
 * database is marked staging. Production only stamps the marker in the background, so a slow or
 * unreachable database never delays the server start and never stops it.
 */
export async function registerBootGuard(): Promise<void> {
  if (!isStaging()) {
    void assertEnvironmentAtBoot().catch(() => undefined);
    return;
  }
  try {
    await assertEnvironmentAtBoot();
  } catch {
    console.error('[boot] refused');
    process.exit(1);
  }
}
