import { projectRoot } from "./paths";
import { expect, test } from "bun:test";
import { createBackupUpdate, runBackupUpdate } from "../../operations/backup-update";
import { nativeBackupCommand } from "../../operations/native-backups";
import { createOperationsHandler } from "../../operations/handler";
import { loadConfig } from "../../config";

test("backup updates coalesce, retain partial results and limit repeat work", async () => {
  let calls = 0, clock = 0, finish: (value: any) => void = () => {};
  const report = { verifiedDatabases: 2, skipped: [], failures: [{ source: "app", error: "Use app procedure" }] };
  const job = createBackupUpdate(async () => ({}), async () => { calls++; return new Promise(resolve => { finish = resolve; }); }, () => clock);
  expect(job.start().running).toBe(true);
  job.start();
  await Bun.sleep(1);
  expect(calls).toBe(1);
  finish(report);
  await Bun.sleep(1);
  expect(job.status()).toEqual({ running: false, result: report });
  job.start();
  expect(job.status().running).toBe(false);
  clock = 60001;
  expect(job.start().running).toBe(true);
  await Bun.sleep(1);
  finish(report);
});

test("incomplete inventory stops before backups and background errors stay private", async () => {
  await expect(runBackupUpdate({ stale: true })).rejects.toThrow("Incomplete inventory");
  await expect(runBackupUpdate({ coverage: { databases: { complete: false } } })).rejects.toThrow("Incomplete inventory");
  const job = createBackupUpdate(async () => { throw new Error("secret internal error"); });
  job.start();
  await Bun.sleep(1);
  expect(job.status().error).toContain("Existing backups were kept");
  expect(JSON.stringify(job.status())).not.toContain("secret");
});

test("backup actions deny public, cross-site, missing action and unsupported methods without starting work", async () => {
  let calls = 0;
  const job = { status: () => ({ running: false }), start: () => { calls++; return { running: true }; } };
  for (const access of ["private", "public"]) {
    const config = loadConfig(projectRoot + "/../zo-router/" + access + ".routes.json");
    const handler = createOperationsHandler(config, [], false, undefined, job);
    const request = (method: string, headers = {}) => handler(new Request("http://localhost/operations/api/backups/update", { method, headers }));
    if (access === "public") {
      expect((await request("POST", { "X-Garden-Action": "update-backups" })).status).toBe(404);
      expect((await request("GET")).status).toBe(404);
      continue;
    }
    expect((await request("GET")).status).toBe(200);
    expect(calls).toBe(0);
    expect((await request("POST")).status).toBe(403);
    for (const headers of [{ origin: "https://evil.invalid" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }]) {
      expect((await request("POST", { ...headers, "X-Garden-Action": "update-backups" })).status).toBe(403);
    }
    expect((await request("DELETE")).status).toBe(405);
    expect(calls).toBe(0);
    const response = await request("POST", { "X-Garden-Action": "update-backups", origin: config.gatewayUrl });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(calls).toBe(1);
  }
});

test("scoped checks select one inventory ID, reject unknown sources and separate job results", async () => {
  const first = { id: "database:first" }, other = { id: "database:other" };
  const inventory = { databases: [first, other, { id: "database:retained", backupOnly: true }], coverage: { databases: { complete: true } } };
  const report = { verifiedDatabases: 1, skipped: [], failures: [] };
  let received: any, receivedId: string | string[] | undefined, calls = 0, clock = 0;
  const job = createBackupUpdate(async () => inventory, async (value, id) => { received = value; receivedId = id; calls++; return report; }, () => clock);
  expect(job.start(first.id).databaseId).toBe(first.id);
  expect(() => job.start(other.id)).toThrow("Another backup check");
  expect(() => job.start()).toThrow("Another backup check");
  await Bun.sleep(1);
  expect(received.databases).toEqual([first]);
  expect(receivedId).toBe(first.id);
  expect(received.coverage.databases.complete).toBe(true);
  expect(job.status()).toEqual({ running: false, databaseId: first.id, result: report });
  expect(job.start(first.id).result).toEqual(report);
  expect(calls).toBe(1);
  expect(() => job.start(other.id)).toThrow("Wait a minute");
  clock = 60001;
  job.start(other.id);
  await Bun.sleep(1);
  expect(received.databases).toEqual([other]);
  for (const id of ["database:missing", "database:retained", "/arbitrary/path"]) {
    let invalidCalls = 0;
    const invalid = createBackupUpdate(async () => inventory, async () => { invalidCalls++; return report; });
    invalid.start(id);
    await Bun.sleep(1);
    expect(invalid.status().error).toContain("Existing backups were kept");
    expect(invalidCalls).toBe(0);
  }
  expect(calls).toBe(2);
});

test("selected backups use only requested source IDs and coalesce reordered selections", async () => {
  const first = { id: "database:first" }, second = { id: "database:second" }, other = { id: "database:other" };
  const inventory = { databases: [first, other, second], coverage: { databases: { complete: true } } };
  const report = { verifiedDatabases: 2, skipped: [], failures: [] };
  let calls = 0;
  const collect = async () => inventory;
  const run = async (value: typeof inventory) => {
    expect(value.databases).toEqual([first, second]);
    calls += 1;
    return report;
  };
  const job = createBackupUpdate(collect, run);
  const selected = [first.id, second.id];
  expect(job.start([...selected].reverse())).toEqual({ running: true, databaseIds: selected });
  expect(job.start(selected).running).toBe(true);
  expect(() => job.start([first.id])).toThrow("Another backup check");
  expect(() => job.start()).toThrow("Another backup check");
  await Bun.sleep(1);
  expect(job.status()).toEqual({ running: false, databaseIds: selected, result: report });
  const invalid = createBackupUpdate(collect, run);
  invalid.start([first.id, "database:missing"]);
  await Bun.sleep(1);
  expect(invalid.status().error).toContain("Existing backups were kept");
  expect(calls).toBe(1);
});

test("bulk leaves fresh copies alone and a scoped request reports an exclusion", async () => {
  const row = { id: "database:fresh", path: "/fixture.sqlite", category: "application", engine: "SQLite", backup: { status: "snapshot found" } };
  const inventory = { databases: [row], coverage: { databases: { complete: true } } };
  expect(await runBackupUpdate(inventory)).toEqual({ verifiedDatabases: 0, skipped: [], failures: [] });
  expect(await runBackupUpdate({ ...inventory, databases: [{ ...row, backupExcluded: true }] }, row.id)).toEqual({
    verifiedDatabases: 0, skipped: [{ source: row.path, reason: "excluded by owner" }], failures: []
  });
  expect(await runBackupUpdate(inventory, [row.id])).toEqual({
    verifiedDatabases: 0, skipped: [{ source: row.path, reason: "backup no longer missing or outdated" }], failures: []
  });
  expect(await runBackupUpdate({ ...inventory, databases: [{ ...row, nativeBackupOwner: "Orin" }] }, [row.id])).toEqual({
    verifiedDatabases: 0, skipped: [{ source: row.path, reason: "app-managed backup" }], failures: []
  });
});

test("owner backup dispatch is exact, selected only, exclusion-aware and preserves unchanged results", async () => {
  const paths = [
    "/home/workspace/Start/pal/pal-agent-orin/workspace/karma.sqlite",
    "/root/.hermes/profiles/orin/state.db", "/root/.hermes/profiles/orin/projects.db",
    "/root/.hermes/profiles/runa/state.db", "/root/.hermes/profiles/runa/projects.db"
  ];
  const rows = paths.map((path, index) => ({ path, id: "database:" + path,
    nativeBackupOwner: index < 3 ? "Orin" : "Runa", owner: index < 3 ? "agent:orin" : "agent:runa",
    backupSchedule: { source: index < 3 ? "garden" : "unreported" }, backup: { status: "old snapshot" } }));
  for (const row of rows) expect(nativeBackupCommand(row)).toBeDefined();
  expect(nativeBackupCommand({ ...rows[0], nativeBackupOwner: "Runa" })).toBeUndefined();
  expect(nativeBackupCommand({ ...rows[0], id: "database:wrong" })).toBeUndefined();
  expect(nativeBackupCommand({ ...rows[0], path: rows[0].path + ".other" })).toBeUndefined();
  expect(nativeBackupCommand({ path: "/fixture.sqlite", id: "database:/fixture.sqlite" })).toBeUndefined();
  const calls: string[] = [];
  const runner = async (row: typeof rows[number]) => { calls.push(row.id); return true; };
  const inventory = { databases: rows, coverage: { databases: { complete: true } } };
  const result = await runBackupUpdate(inventory, rows[0].id, false, runner);
  expect(calls).toEqual([rows[0].id]);
  expect(result.unchangedDatabases).toBe(1);
  expect(result.verifiedDatabases).toBe(0);
  await runBackupUpdate(inventory, undefined, true, runner);
  expect(calls).toEqual([rows[0].id, rows[0].id, rows[1].id, rows[2].id]);
  await runBackupUpdate({ ...inventory, databases: [{ ...rows[0], backupExcluded: true }] }, rows[0].id, false, runner);
  expect(calls).toHaveLength(4);
  const failed = await runBackupUpdate(inventory, rows[1].id, false, async () => { throw new Error("private details"); });
  expect(failed.failures).toHaveLength(1);
  expect(JSON.stringify(failed)).not.toContain("private details");
});

test("scoped schedules use the shared worker and reject a duplicate app schedule", async () => {
  const row = { id: "database:/root/.hermes/profiles/orin/projects.db",
    path: "/root/.hermes/profiles/orin/projects.db", nativeBackupOwner: "Orin", backupSchedule: { source: "unreported" } };
  let calls = 0;
  const job = createBackupUpdate(async () => ({ databases: [row] }), async (_inventory, id, scheduled) => {
    expect(id).toBe(row.id);
    expect(scheduled).toBe(true);
    calls++;
    return { verifiedDatabases: 1, skipped: [], failures: [] };
  });
  const pending = job.runScheduled(row.id);
  expect(job.runScheduled(row.id)).toBeNull();
  expect(() => job.start(row.id)).toThrow("scheduled");
  await pending;
  expect(calls).toBe(1);
  Object.assign(row.backupSchedule, { status: "scheduled" });
  await expect(job.runScheduled(row.id)).rejects.toThrow("app already schedules");
  expect(calls).toBe(1);
});

test("scoped action validates IDs and returns conflicts without leaking errors", async () => {
  const config = loadConfig(projectRoot + "/../zo-router/private.routes.json");
  let selected: string | string[] | undefined;
  const job = { status: () => ({ running: false }), start: (id?: string | string[]) => {
    selected = id;
    if (id === "database:busy") throw new Error("private detail");
    return { running: true, databaseId: id };
  } };
  const handler = createOperationsHandler(config, [], false, undefined, job);
  const request = (id: string) => handler(new Request("http://localhost/operations/api/backups/update?database=" + encodeURIComponent(id),
    { method: "POST", headers: { "X-Garden-Action": "update-backups" } }));
  expect((await request("/arbitrary/path")).status).toBe(400);
  expect(selected).toBeUndefined();
  const response = await request("database:chosen");
  expect(await response.json()).toEqual({ running: true, databaseId: "database:chosen" });
  expect(selected).toBe("database:chosen");
  const conflict = await request("database:busy");
  expect(conflict.status).toBe(409);
  expect(await conflict.text()).not.toContain("private detail");
  const requestSelection = (body?: string, action = "update-backups") => handler(new Request(
    "http://localhost/operations/api/backups/update?database=selection",
    { method: "POST", headers: { "X-Garden-Action": action }, body }));
  for (const body of [undefined, "invalid", "{}", '{"databaseIds":[]}', '{"databaseIds":["/arbitrary/path"]}', " ".repeat(65537)]) {
    expect((await requestSelection(body)).status).toBe(400);
  }
  expect((await requestSelection('{"databaseIds":["database:chosen"]}', "invalid")).status).toBe(403);
  expect(selected).toBe("database:busy");
  expect((await requestSelection('{"databaseIds":["database:chosen","database:other"]}')).status).toBe(200);
  expect(selected).toEqual(["database:chosen", "database:other"]);
});

test("native cleanup reports preserve successful backup outcomes", async () => {
  const row = { id: "database:/root/.hermes/profiles/runa/state.db", path: "/root/.hermes/profiles/runa/state.db",
    nativeBackupOwner: "Runa", backup: { status: "old snapshot" } };
  const inventory = { coverage: { databases: { complete: true } }, databases: [row] };
  const result = await runBackupUpdate(inventory, row.id, false, async () => ({ unchanged: false, prunedCopies: 2 }));
  expect(result).toMatchObject({ verifiedDatabases: 1, prunedCopies: 2, failures: [] });
  const warning = { source: row.path, error: "Backup saved; cleanup needs attention." };
  const partial = await runBackupUpdate(inventory, row.id, true, async () => ({ unchanged: false, retentionWarnings: [warning] }));
  expect(partial).toMatchObject({ verifiedDatabases: 1, failures: [], retentionWarnings: [warning] });
});
