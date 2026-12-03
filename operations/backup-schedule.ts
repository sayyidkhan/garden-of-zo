import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BackupResult } from "./backup-update";

const defaultPath = join(import.meta.dir, "backup-schedule.local.json");
const day = 86_400_000;
const singaporeOffset = 8 * 60 * 60_000;
type Settings = { enabled: boolean; time: string; keepCopies?: number | null };
type Run = { slot: number; finishedAt: number; copies: number; unchanged: number; failed: number; error?: string; failedSources: string[]; retentionWarnings?: string[] };
type Saved = Settings & { configuredAt: number; last?: Run };
export type ScheduleStatus = Settings & { running: boolean; nextAt: string | null; last?: Run; unavailable?: boolean };

export function validBackupSettings(value: any): value is Settings {
  return value && typeof value.enabled === "boolean" && typeof value.time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time) &&
    (value.keepCopies === undefined || value.keepCopies === null || (Number.isSafeInteger(value.keepCopies) && value.keepCopies >= 1 && value.keepCopies <= 1000));
}

function dueSlot(time: string, now: number) {
  const [hours, minutes] = time.split(":").map(Number);
  const today = Math.floor((now + singaporeOffset) / day) * day - singaporeOffset + (hours * 60 + minutes) * 60_000;
  return today > now ? today - day : today;
}

async function readSchedule(path: string): Promise<Saved> {
  let value;
  try {
    const text = await readFile(path, "utf8");
    if (text.length > 262144) throw new Error("Invalid backup schedule");
    value = JSON.parse(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { enabled: false, time: "04:30", configuredAt: 0 };
    throw error;
  }
  const saved: Saved = value;
  if (!validBackupSettings(saved) || !Number.isSafeInteger(saved.configuredAt) || saved.configuredAt < 0) throw new Error("Invalid backup schedule");
  if (value.last && (!["slot", "finishedAt", "copies", "unchanged", "failed"].every(key =>
    Number.isSafeInteger(value.last[key]) && value.last[key] >= 0) ||
    (value.last.error !== undefined && typeof value.last.error !== "string") ||
    !Array.isArray(value.last.failedSources) || value.last.failedSources.some((source: unknown) => typeof source !== "string"))) {
    throw new Error("Invalid backup run record");
  }
  if (value.last?.retentionWarnings !== undefined && (!Array.isArray(value.last.retentionWarnings) ||
      value.last.retentionWarnings.some((source: unknown) => typeof source !== "string"))) throw new Error("Invalid cleanup record");
  return value;
}

async function writeSchedule(path: string, value: Saved) {
  const temporary = path + "." + randomUUID() + ".tmp";
  const text = JSON.stringify(value) + "\n";
  if (text.length > 262144) throw new Error("Backup schedule record is too large");
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export function createBackupSchedule(run: () => Promise<BackupResult> | null, path = defaultPath, now = Date.now) {
  let ticking = false;
  let running = false;
  let saving = false;
  let lastAttempt = -Infinity;

  function status(value: Saved): ScheduleStatus {
    const time = now();
    const slot = dueSlot(value.time, time);
    const pending = slot >= value.configuredAt && slot > (value.last?.slot ?? -1);
    const next = pending ? Math.max(time, lastAttempt + 60_000) : slot + day;
    return { enabled: value.enabled, time: value.time, keepCopies: value.keepCopies ?? null, running,
      nextAt: value.enabled && !running ? new Date(next).toISOString() : null, last: value.last };
  }

  const get = async (): Promise<ScheduleStatus> => {
    try { return status(await readSchedule(path)); }
    catch { return { enabled: false, time: "04:30", running, nextAt: null, unavailable: true }; }
  };

  const save = async (settings: Settings) => {
    if (!validBackupSettings(settings)) throw new Error("Invalid backup settings");
    if (saving || ticking) throw new Error("Backup schedule is busy");
    saving = true;
    try {
      const previous = await readSchedule(path);
      const sameSchedule = previous.enabled === settings.enabled && previous.time === settings.time;
      const keepCopies = settings.keepCopies === undefined ? previous.keepCopies ?? null : settings.keepCopies;
      if (sameSchedule && keepCopies === (previous.keepCopies ?? null)) return status(previous);
      const value = { ...previous, enabled: settings.enabled, time: settings.time, keepCopies,
        configuredAt: sameSchedule ? previous.configuredAt : now() };
      await writeSchedule(path, value);
      return status(value);
    } finally { saving = false; }
  };

  const tick = async () => {
    if (ticking || saving || now() - lastAttempt < 60_000) return;
    ticking = true;
    try {
      const value = await readSchedule(path);
      const slot = dueSlot(value.time, now());
      if (!value.enabled || slot < value.configuredAt || slot <= (value.last?.slot ?? -1)) return;
      const pending = run();
      if (!pending) return;
      lastAttempt = now();
      running = true;
      const last: Run = { slot, finishedAt: 0, copies: 0, unchanged: 0, failed: 0, failedSources: [] };
      try {
        const result = await pending;
        last.copies = result.verifiedDatabases;
        last.unchanged = (result.unchangedDatabases || 0) + result.skipped.filter(item => item.reason === "verified unchanged backup").length;
        last.failed = result.failures.length;
        last.failedSources = result.failures.map(item => item.source).filter((source): source is string => typeof source === "string");
        if (result.retentionWarnings?.length) last.retentionWarnings = result.retentionWarnings.map(item => item.source || "Unknown database");
      } catch { last.error = "Garden could not finish the scheduled backup. Check inventory and try a manual backup."; }
      last.finishedAt = now();
      await writeSchedule(path, { ...value, last });
    } finally { running = false; ticking = false; }
  };

  return { get, save, tick };
}
