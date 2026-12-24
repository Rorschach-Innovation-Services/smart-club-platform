/**
 * The SST stage (`SST_STAGE`, else `SST_RESOURCE_App.stage` — what `sst shell` and deployed
 * functions carry), or null. The backfill/resend scripts' stage detection lives here so the
 * notice sender and the startup guard (runtime-guard.ts) apply the same rule. Re-exported by
 * env.ts. No imports: runtime-guard.ts loads first, from env.ts.
 */
export function sstStage(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.SST_STAGE?.trim()) return env.SST_STAGE.trim();
  try {
    const app = env.SST_RESOURCE_App ? JSON.parse(env.SST_RESOURCE_App) : null;
    return typeof app?.stage === 'string' ? app.stage : null;
  } catch {
    return null;
  }
}
