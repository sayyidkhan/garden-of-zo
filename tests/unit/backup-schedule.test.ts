import { projectRoot } from "./paths";
import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { annotateBackupOwners } from "../../operations/backup-owners";
import { createBackupSchedule } from "../../operations/backup-schedule";
import { createOwnerBackupSchedules } from "../../operations/owner-backup-schedules";
import { createOperationsHandler } from "../../operations/handler";
import { loadConfig } from "../../config";

const scratch = join(projectRoot, "_scratch");
beforeAll(() => mkdir(scratch, { recursive: true }));

test("owner schedules persist per database, run one scoped procedure and retain unchanged outcomes", async () => {
  const dir = await mkdtemp(join(scratch, "owner-schedules-"));
  try {
    let now = Date.parse("2026-12-02T20:00:00Z");
    const calls: string[] = [];
    const id = "database:/root/.hermes/profiles/runa/projects.db";
    const other = "database:/root/.hermes/profiles/runa/state.db";
    const run = (databaseId: string) => {
      calls.push(databaseId);
      return Promise.resolve({ verifiedDatabases: 0, unchangedDatabases: 1, skipped: [], failures: [] });
    };
    let schedules = createOwnerBackupSchedules(run, dir, () => now);
    expect((await schedules.get(id)).configured).toBe(false);
    await expect(schedules.save("database:unknown", { enabled: true, time: "04:30" })).rejects.toThrow();
    await schedules.save(id, { enabled: true, time: "04:30" });
    expect((await schedules.get(other)).enabled).toBe(false);
    await schedules.tick();
    expect(calls).toEqual([]);
    now += 31 * 60_000;
    await schedules.tick();
    expect(calls).toEqual([id]);
    expect((await schedules.get(id)).last).toMatchObject({ unchanged: 1, failed: 0 });
    schedules = createOwnerBackupSchedules(run, dir, () => now);
    await schedules.tick();
    expect(calls).toEqual([id]);
    const rows = [{ id, nativeBackupAvailable: true, backupSchedule: { source: "unreported" } }];
    await schedules.annotate(rows);
    expect(rows[0]).toMatchObject({ canScheduleBackup: true, gardenBackupSchedule: { configured: true, enabled: true, time: "04:30" } });
    await schedules.save(id, { enabled: false, time: "04:30" });
    now += 86_400_000;
    await schedules.tick();
    expect(calls).toEqual([id]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("daily settings, Singapore calendar, overlap, and restart recovery", async () => {
  const dir = await mkdtemp(join(scratch, "schedule-test-"));
  try {
    const file = join(dir, "schedule.json");
    let now = Date.parse("2026-11-30T20:00:00Z");
    let calls = 0;
    let busy = true;
    const run = () => {
      if (busy) return null;
      calls++;
      return Promise.resolve({ verifiedDatabases: 2, skipped: [{ reason: "verified unchanged backup" }], failures: [] });
    };
    let schedule = createBackupSchedule(run, file, () => now);
    expect((await schedule.get()).enabled).toBe(false);
    const saved = await schedule.save({ enabled: true, time: "04:30" });
    expect(saved.nextAt).toBe("2026-11-30T20:30:00.000Z");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await schedule.tick();
    expect(calls).toBe(0);
    now = Date.parse("2026-11-30T20:31:00Z");
    await schedule.tick();
    expect(calls).toBe(0);
    busy = false;
    await Promise.all([schedule.tick(), schedule.tick()]);
    expect(calls).toBe(1);
    expect((await schedule.get()).last).toMatchObject({ copies: 2, unchanged: 1, failed: 0 });
    schedule = createBackupSchedule(run, file, () => now);
    await schedule.tick();
    expect(calls).toBe(1);
    now = Date.parse("2026-12-03T04:00:00Z");
    await schedule.tick();
    expect(calls).toBe(2);
    await schedule.save({ enabled: false, time: "04:30" });
    expect((await schedule.get()).nextAt).toBeNull();
    now += 86_400_000;
    await schedule.tick();
    expect(calls).toBe(2);
    expect(JSON.parse(await readFile(file, "utf8")).last.copies).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Orin uses the shared Garden scheduler while other app declarations remain separate", async () => {
  const dir = await mkdtemp(join(scratch, "backup-reports-test-"));
  try {
    const reports = join(dir, "reports.json");
    const karmaPath = "/home/workspace/Start/pal/pal-agent-orin/workspace/karma.sqlite";
    const rows: Record<string, any>[] = [
      { id: "database:app", owner: "app:sample", projectName: "Sample", category: "application", engine: "SQLite" },
      { id: "database:" + karmaPath, path: karmaPath, name: "karma.sqlite", owner: "agent:orin", nativeBackupOwner: "Orin", category: "application", engine: "SQLite" },
      { id: "database:runa", nativeBackupOwner: "Runa", category: "agent runtime", engine: "SQLite" },
      { id: "database:garden", category: "application", engine: "SQLite" }
    ];
    await writeFile(reports, JSON.stringify([{ databaseId: rows[0].id, ownerId: rows[0].owner, status: "scheduled", schedule: "Daily at 02:00 SGT" }]));
    expect(await annotateBackupOwners(rows, [], reports)).toBe(true);
    expect(rows[0].backupSchedule).toMatchObject({ source: "reported", manager: "Sample", status: "scheduled" });
    expect(rows[1].backupSchedule).toEqual({ source: "garden", manager: "Garden of Zo" });
    expect(rows[2].backupSchedule).toEqual({ source: "unreported", manager: "Runa" });
    expect(rows[3].backupSchedule.source).toBe("garden");
    expect(JSON.stringify(rows)).not.toContain("PRIVATE");
    await writeFile(reports, "{}");
    const issues: Record<string, any>[] = [];
    expect(await annotateBackupOwners(rows, issues, reports)).toBe(false);
    expect(rows[3].backupSchedule.source).toBe("unavailable");
    expect(issues).toHaveLength(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("private schedule endpoint validates settings and denies cross-site and public requests", async () => {
  const dir = await mkdtemp(join(scratch, "backup-api-test-"));
  try {
    const schedule = createBackupSchedule(() => null, join(dir, "schedule.json"));
    for (const access of ["private", "public"]) {
      const file = join(projectRoot, "../zo-router", access + ".routes.json");
      const config = loadConfig(file);
      const handler = createOperationsHandler(config, [], false, undefined, undefined, undefined, schedule);
      const request = (payload: string, headers: HeadersInit) => handler(new Request(
        "http://localhost/operations/api/backups/schedule", { method: "POST", body: payload, headers }));
      const headers = { "X-Garden-Action": "set-backup-schedule", origin: config.gatewayUrl };
      if (access === "public") {
        expect((await request('{"enabled":true,"time":"04:30"}', headers)).status).toBe(404);
        continue;
      }
      expect((await request('{"enabled":true,"time":"04:30"}', {})).status).toBe(403);
      expect((await request('{"enabled":true,"time":"04:30"}', { ...headers, "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await request('{"enabled":true,"time":"24:30"}', headers)).status).toBe(400);
      for (const value of [0, -1, 1.5, true, "3", 1001]) {
        expect((await request(JSON.stringify({ enabled: true, time: "04:30", keepCopies: value }), headers)).status).toBe(400);
      }
      const response = await request('{"enabled":true,"time":"04:30"}', headers);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ enabled: true, time: "04:30" });
      const limited = await request('{"keepCopies":3}', headers);
      expect(limited.status).toBe(200);
      expect(await limited.json()).toMatchObject({ enabled: true, time: "04:30", keepCopies: 3 });
      await request('{"enabled":false,"time":"05:00"}', headers);
      expect(await schedule.get()).toMatchObject({ enabled: false, time: "05:00", keepCopies: 3 });
      await request('{"keepCopies":null}', headers);
      expect(await schedule.get()).toMatchObject({ enabled: false, time: "05:00", keepCopies: null });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("copy limits persist without rescheduling or deleting copies on save", async () => {
  const dir = await mkdtemp(join(scratch, "retention-settings-"));
  try {
    let now = Date.parse("2026-12-02T20:00:00Z");
    const file = join(dir, "schedule.json");
    const schedule = createBackupSchedule(() => null, file, () => now);
    await schedule.save({ enabled: true, time: "04:30" });
    const original = JSON.parse(await readFile(file, "utf8"));
    const copy = join(dir, "copy.sqlite");
    await writeFile(copy, "saved copy");
    now += 1000;
    await schedule.save({ enabled: true, time: "04:30", keepCopies: 3 });
    expect(JSON.parse(await readFile(file, "utf8")).configuredAt).toBe(original.configuredAt);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(copy, "utf8")).toBe("saved copy");
    await schedule.save({ enabled: false, time: "05:00" });
    expect((await createBackupSchedule(() => null, file).get()).keepCopies).toBe(3);
    await expect(schedule.save({ enabled: true, time: "04:30", keepCopies: 0 })).rejects.toThrow();
    expect((await schedule.get()).keepCopies).toBe(3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
