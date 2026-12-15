// Runs once when a Next.js server instance starts (node_modules/next/dist/docs/01-app/02-guides/instrumentation.md).
export async function register() {
  // Node runtime only (the import is removed from the Edge build), and never while `next build` collects pages.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    const { registerBootGuard } = await import('@/lib/runtime/boot-node');
    await registerBootGuard();
  }
}
