import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { supportsGardenBackup } from "./backup-owners";
import { gardenManagesNativeBackup, nativeBackupCommand, runNativeBackup } from "./native-backups";
import { cloudEnabled, syncCloudBackups } from "./cloud-backups";

export type BackupResult = {
  verifiedDatabases: number;
  unchangedDatabases?: number;
  cloud?: { uploaded?: number; unchanged?: number; failed?: number; disabled?: boolean; error?: string; cleanupWarnings?: number };
  prunedCopies?: number;
  retentionWarnings?: { source?: string; error?: string }[];
  skipped: { source?: string; reason?: string }[];
  failures: { source?: string; error?: string }[];
};
type BackupScope = string | string[];
type State = { running: boolean; result?: BackupResult; error?: string; databaseId?: string; databaseIds?: string[] };

export async function runBackupUpdate(inventory: any, scope?: BackupScope, scheduled = false, nativeRun: (row: any) => Promise<boolean | { unchanged: boolean; prunedCopies?: number; retentionWarnings?: { source?: string; error?: string }[] }> = runNativeBackup): Promise<BackupResult> {
  if (inventory.stale || !inventory.coverage?.databases?.complete) throw new Error("Incomplete inventory");
  if (inventory.coverage.backupOwnersComplete === false) throw new Error("Backup owner reports are unavailable");
  const skipped: BackupResult["skipped"] = [];
  const single = typeof scope === "string";
  const selectedIds = scope === undefined ? null : new Set(single ? [scope] : scope);
  const databases = inventory.databases.filter((row: any) => {
    if (selectedIds && !selectedIds.has(row.id)) return false;
    const reason = row.backupExcluded ? "excluded by owner" :
      row.nativeBackupOwner && (!nativeBackupCommand(row) ||
        (!selectedIds && !(gardenManagesNativeBackup(row) && row.backupSchedule?.source === "garden"))) ? "app-managed backup" :
      !row.nativeBackupOwner && !supportsGardenBackup(row) ? "unsupported database" :
      !scheduled && !single && !["unknown", "old snapshot"].includes(row.backup?.status) ? "backup no longer missing or outdated" : null;
    if (selectedIds && reason) skipped.push({ source: row.path, reason });
    return !reason;
  });
  if (!databases.length) return { verifiedDatabases: 0, skipped, failures: [] };
  const nativeResult: BackupResult = { verifiedDatabases: 0, unchangedDatabases: 0, skipped, failures: [] };
  for (const row of databases.filter((row: any) => row.nativeBackupOwner)) {
    try {
      const result = await nativeRun(row);
      const unchanged = typeof result === "boolean" ? result : result.unchanged;
      if (unchanged) nativeResult.unchangedDatabases!++;
      else nativeResult.verifiedDatabases++;
      if (typeof result !== "boolean") {
        if (result.prunedCopies) nativeResult.prunedCopies = (nativeResult.prunedCopies || 0) + result.prunedCopies;
        if (result.retentionWarnings?.length) nativeResult.retentionWarnings = [...nativeResult.retentionWarnings || [], ...result.retentionWarnings];
      }
    } catch {
      nativeResult.failures.push({ source: row.path, error: "The owner's backup procedure failed. Check its backup tool and retry." });
    }
  }
  const gardenDatabases = databases.filter((row: any) => !row.nativeBackupOwner);
  if (!gardenDatabases.length) return nativeResult;
  const selected = { ...inventory, databases: gardenDatabases };
  const scratch = join(import.meta.dir, "../_scratch");
  await mkdir(scratch, { recursive: true });
  const folder = await mkdtemp(join(scratch, "backup-update-"));
  try {
    const input = join(folder, "inventory.json");
    await writeFile(input, JSON.stringify(selected), { mode: 0o600 });
    const process = Bun.spawn(["python3", join(import.meta.dir, "database_backups.py"), "--inventory", input, scheduled ? "--scheduled" : "--refresh-existing"],
      { stdout: "pipe", stderr: "ignore" });
    const timeout = setTimeout(() => process.kill(), 600_000);
    try {
      const [output, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
      if (![0, 1].includes(code)) throw new Error("Backup process failed");
      const result = JSON.parse(output);
      if (!Number.isInteger(result.verifiedDatabases) || !Array.isArray(result.skipped) || !Array.isArray(result.failures)) throw new Error("Invalid backup report");
      return { verifiedDatabases: result.verifiedDatabases + nativeResult.verifiedDatabases,
        unchangedDatabases: nativeResult.unchangedDatabases,
        prunedCopies: (result.prunedCopies || 0) + (nativeResult.prunedCopies || 0),
        retentionWarnings: [...result.retentionWarnings || [], ...nativeResult.retentionWarnings || []],
        skipped: [...skipped, ...result.skipped], failures: [...nativeResult.failures, ...result.failures] };
    } finally { clearTimeout(timeout); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}

async function runBackupWithCloud(inventory: any, scope?: BackupScope, scheduled = false) {
  const result = await runBackupUpdate(inventory, scope, scheduled);
  result.cloud = await syncCloudBackups(inventory, scope);
  return result;
}

export function createBackupUpdate(collect: () => Promise<any>, run = runBackupWithCloud, now = Date.now) {
  let state: State = { running: false };
  let finishedAt = -Infinity;
  let scheduledRunning = false;
  let lastCloudAttempt = -Infinity;
  return {
    retryCloud: async () => {
      if (scheduledRunning || state.running || now() - lastCloudAttempt < 600_000 || !await cloudEnabled()) return;
      // Recheck after the asynchronous configuration read.
      if (scheduledRunning || state.running) return;
      lastCloudAttempt = now();
      scheduledRunning = true;
      try { await syncCloudBackups(await collect(), undefined, true); }
      finally { scheduledRunning = false; }
    },
    status: () => scheduledRunning ? { running: true } : state,
    runScheduled: (databaseId?: string) => {
      if (scheduledRunning || state.running) return null;
      scheduledRunning = true;
      return collect().then(inventory => {
        if (databaseId) {
          const row = inventory.databases.find((item: any) => item.id === databaseId && !item.backupOnly);
          if (!row || !nativeBackupCommand(row)) throw new Error("Unknown owner database");
          if (row.backupSchedule?.status === "scheduled") throw new Error("The app already schedules this database");
        }
        return run(inventory, databaseId, true);
      }).finally(() => { scheduledRunning = false; });
    },
    start: (target?: BackupScope) => {
      const scope = typeof target === "string" ? { databaseId: target } :
        target ? { databaseIds: [...new Set(target)].sort() } : {};
      if (scheduledRunning) throw new Error("A scheduled Garden backup is running. Wait for it to finish.");
      if (state.running || now() - finishedAt < 60_000) {
        if (scope.databaseId !== state.databaseId || JSON.stringify(scope.databaseIds) !== JSON.stringify(state.databaseIds)) {
          throw new Error("Another backup check is running or just finished. Wait a minute, then try again.");
        }
        return state;
      }
      state = { running: true, ...scope };
      const requested = scope.databaseIds ?? (scope.databaseId ? [scope.databaseId] : null);
      void collect().then(inventory => {
        if (!requested) return inventory;
        const ids = new Set(requested);
        const databases = inventory.databases.filter((row: any) => !row.backupOnly && ids.has(row.id));
        if (databases.length !== ids.size) throw new Error("Unknown database");
        return { ...inventory, databases };
      }).then(inventory => run(inventory, scope.databaseIds ?? scope.databaseId)).then(result => { state = { running: false, result, ...scope }; }).catch(() => {
        state = { running: false, ...scope, error: "The backup check could not finish. Refresh Garden to see current evidence, then try again. Existing backups were kept." };
      }).finally(() => { finishedAt = now(); });
      return state;
    }
  };
}
