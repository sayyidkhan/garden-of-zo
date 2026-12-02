import { createHash } from "node:crypto";
import { join } from "node:path";
import { createBackupSchedule } from "./backup-schedule";
import { independentlyScheduledBackupIds } from "./native-backups";
import type { BackupResult } from "./backup-update";

export function createOwnerBackupSchedules(
  run: (databaseId: string) => Promise<BackupResult> | null,
  directory = import.meta.dir,
  now = Date.now
) {
  const schedules = new Map(independentlyScheduledBackupIds.map(id => {
    const hash = createHash("sha256").update(id).digest("hex").slice(0, 24);
    const path = join(directory, "backup-owner-schedule-" + hash + ".local.json");
    return [id, { path, schedule: createBackupSchedule(() => run(id), path, now) }] as const;
  }));
  const get = async (id: string) => {
    const entry = schedules.get(id);
    if (!entry) throw new Error("Unsupported backup schedule");
    return { ...await entry.schedule.get(), configured: await Bun.file(entry.path).exists() };
  };
  return {
    get,
    save: async (id: string, settings: { enabled: boolean; time: string }) => {
      const entry = schedules.get(id);
      if (!entry) throw new Error("Unsupported backup schedule");
      const status = await entry.schedule.save(settings);
      return { ...status, configured: await Bun.file(entry.path).exists() };
    },
    tick: async () => {
      for (const { schedule } of schedules.values()) {
        try { await schedule.tick(); }
        catch { console.error("Garden could not read or save an owner backup schedule."); }
      }
    },
    annotate: async (databases: Record<string, any>[]) => {
      for (const row of databases) {
        if (!schedules.has(row.id)) continue;
        row.gardenBackupSchedule = await get(row.id);
        row.canScheduleBackup = row.nativeBackupAvailable &&
          ["unreported", "manual"].includes(row.backupSchedule?.status || row.backupSchedule?.source);
      }
    }
  };
}
