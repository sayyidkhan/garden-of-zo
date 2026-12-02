import { join } from "node:path";
import { gardenManagesNativeBackup } from "./native-backups";

const reportsPath = join(import.meta.dir, "backup-owners.local.json");
type Row = Record<string, any>;
type Report = {
  databaseId: string; ownerId: string; status: "scheduled" | "paused" | "manual"; schedule?: string;
  nextAt?: string; lastAt?: string; lastResult?: "succeeded" | "failed";
};

export type DatabaseBackupSchedule = {
  source: "garden" | "hermes" | "reported" | "unreported" | "unsupported" | "unavailable";
  manager?: string; status?: "scheduled" | "paused" | "manual"; schedule?: string;
  nextAt?: string; lastAt?: string; lastResult?: "succeeded" | "failed";
};

function date(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 40 && /(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)) ? value : undefined;
}

async function readBounded(path: string) {
  const file = Bun.file(path);
  if (file.size > 262144) throw new Error("Backup schedule metadata is too large");
  return file.json();
}

function validReport(value: any): value is Report {
  return value && typeof value.databaseId === "string" && value.databaseId.startsWith("database:") &&
    value.databaseId.length <= 4096 && typeof value.ownerId === "string" && value.ownerId.length <= 120 &&
    ["scheduled", "paused", "manual"].includes(value.status) &&
    (value.status === "manual" || (typeof value.schedule === "string" && value.schedule.trim().length > 0 &&
      value.schedule.length <= 100 && !/[\x00-\x1f\x7f]/.test(value.schedule))) &&
    (value.nextAt === undefined || !!date(value.nextAt)) && (value.lastAt === undefined || !!date(value.lastAt)) &&
    (value.lastResult === undefined || ["succeeded", "failed"].includes(value.lastResult));
}

export function supportsGardenBackup(row: Row) {
  return !row.backupOnly && row.engine === "SQLite" && ["application", "agent runtime"].includes(row.category);
}

export async function annotateBackupOwners(databases: Row[], issues: Row[], path = reportsPath) {
  const reports = new Map<string, Report>();
  let complete = true;
  try {
    const values = await readBounded(path);
    if (!Array.isArray(values) || values.length > 2000 || values.some(value => !validReport(value))) throw new Error();
    for (const value of values) {
      if (reports.has(value.databaseId)) throw new Error();
      reports.set(value.databaseId, value);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      issues.push({ severity: "warning", message: "App backup schedule reports could not be read. Check Garden’s private backup owner file." });
      reports.clear();
      complete = false;
    }
  }

  for (const row of databases) {
    if (row.category === "backup") continue;
    const report = reports.get(row.id);
    let schedule: DatabaseBackupSchedule;
    if (gardenManagesNativeBackup(row)) {
      schedule = complete ? { source: "garden", manager: "Garden of Zo" } : { source: "unavailable" };
    } else if (report && report.ownerId === row.owner) {
      row.nativeBackupOwner ||= row.projectName || row.owner;
      schedule = { source: "reported", manager: row.nativeBackupOwner, status: report.status,
        schedule: report.status === "manual" ? undefined : report.schedule,
        nextAt: report.status === "scheduled" ? report.nextAt : undefined, lastAt: report.lastAt, lastResult: report.lastResult };
    } else if (row.nativeBackupOwner) {
      schedule = { source: "unreported", manager: row.nativeBackupOwner };
    } else {
      schedule = !supportsGardenBackup(row) ? { source: "unsupported" } :
        complete ? { source: "garden", manager: "Garden of Zo" } : { source: "unavailable" };
    }
    row.backupSchedule = schedule;
    if (report && report.ownerId !== row.owner) {
      issues.push({ severity: "warning", message: "Backup schedule report has a different owner from Garden’s inventory.",
        affected: [row.id], reason: "Garden paused its backup actions for this database until the recorded owners agree.",
        nextStep: "Check the database owner and correct the private backup schedule report." });
      row.nativeBackupOwner ||= "Unconfirmed app owner";
      row.backupSchedule = { source: "unreported", manager: row.nativeBackupOwner };
    }
  }
  return complete;
}
