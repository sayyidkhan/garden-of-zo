import { projectRoot } from "./paths";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBackupPreferences, readBackupPreferences } from "../../operations/backup-preferences";
import { createOperationsHandler } from "../../operations/handler";
import { loadConfig } from "../../config";
import { collectInventory } from "../../operations/inventory";

test("all three preferences persist privately alongside existing exclusions", async () => {
  const folder = await mkdtemp(join(projectRoot, "_scratch/backup-preferences-"));
  const path = join(folder, "preferences.json");
  const inventory = { coverage: { databases: { complete: true } }, databases: [
    { id: "database:codex" }, { id: "database:other" }, { id: "database:retained", backupOnly: true }
  ] };
  try {
    const store = createBackupPreferences(path);
    expect(await readBackupPreferences(path)).toEqual({ excluded: new Set(), included: new Set() });
    await writeFile(path, '{"excluded":["database:codex"]}');
    await Promise.all([store.save(inventory, "database:codex", "back-up"), store.save(inventory, "database:other", "do-not-back-up")]);
    expect(await readBackupPreferences(path)).toEqual({ excluded: new Set(["database:other"]), included: new Set(["database:codex"]) });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await store.save(inventory, "database:codex", "not-assigned");
    expect(await readBackupPreferences(path)).toEqual({ excluded: new Set(["database:other"]), included: new Set() });
    const before = await readFile(path, "utf8");
    for (const id of ["database:missing", "database:retained", "/arbitrary/path"]) {
      await expect(store.save(inventory, id, "do-not-back-up")).rejects.toThrow("source database");
    }
    await expect(store.save({ ...inventory, stale: true }, "database:other", "back-up")).rejects.toThrow();
    await expect(store.save({ ...inventory, coverage: {} }, "database:other", "back-up")).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(before);
    await writeFile(path, '{"excluded":"bad"}');
    await expect(store.save(inventory, "database:codex", "do-not-back-up")).rejects.toThrow("Invalid backup preferences");
    expect(await readFile(path, "utf8")).toBe('{"excluded":"bad"}');
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("backup preference endpoint rejects public, forged and invalid actions and running jobs", async () => {
  let saves = 0;
  const preferences = { save: async () => { saves++; return { databaseId: "", preference: "do-not-back-up" as const, excluded: true }; } };
  for (const access of ["public", "private"]) {
    const config = loadConfig(projectRoot + "/../zo-router/" + access + ".routes.json");
    const handler = createOperationsHandler(config, [], false, undefined, undefined, preferences);
    const request = (method: string, headers = {}, body?: string) => handler(new Request("http://localhost/operations/api/backups/preference", { method, headers, body }));
    if (access === "public") {
      expect((await request("POST", { "X-Garden-Action": "set-backup-preference" }, "{}")).status).toBe(404);
      continue;
    }
    expect((await request("GET")).status).toBe(405);
    expect((await request("POST", {}, "{}")).status).toBe(403);
    for (const extra of [{ origin: "https://evil.invalid" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }]) {
      expect((await request("POST", { ...extra, "X-Garden-Action": "set-backup-preference" }, "{}")).status).toBe(403);
    }
    for (const body of ["invalid", "{}", '{"databaseId":"/tmp/file","preference":"back-up"}', '{"databaseId":"database:a","preference":"false"}', " ".repeat(8193)]) {
      expect((await request("POST", { "X-Garden-Action": "set-backup-preference" }, body)).status).toBe(400);
    }
    const running = createOperationsHandler(config, [], false, undefined,
      { status: () => ({ running: true }), start: () => ({ running: true }) }, preferences);
    const response = await running(new Request("http://localhost/operations/api/backups/preference", {
      method: "POST", headers: { "X-Garden-Action": "set-backup-preference" },
      body: '{"databaseId":"database:a","preference":"do-not-back-up"}'
    }));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toContain("no-store");
  }
  expect(saves).toBe(0);
});

test("inventory retains excluded databases and their evidence but removes their backup warnings", async () => {
  const path = "/home/workspace/_scratch/backup-policy-fixture/state.db";
  const old = "/home/workspace/_scratch/backup-policy-fixture/old.db";
  const discover = async () => ({ services: [], issues: [], coverage: { complete: true },
    youtubeEvidence: { status: "unknown" }, databases: [path, old].map((name, index) => ({
      id: "database:" + name, path: name, name: name.split("/").at(-1), category: "application",
      backup: { status: index ? "old snapshot" : "unknown", lastAt: index ? 1 : null }
    })) });
  const baseline = await collectInventory([], discover, async () => ({ excluded: new Set(), included: new Set(["database:" + path]) }));
  expect(baseline.issues.filter(row => row.kind === "database-backups")).toHaveLength(2);
  expect(baseline.databases.map(row => row.backupPreference)).toEqual(["back-up", "not-assigned"]);
  const excluded = await collectInventory([], discover, async () => ({ excluded: new Set(["database:" + path, "database:" + old]), included: new Set() }));
  expect(excluded.databases).toHaveLength(2);
  expect(excluded.databases.every(row => row.backupExcluded)).toBe(true);
  expect(excluded.databases[1].backup.status).toBe("old snapshot");
  expect(excluded.issues.filter(row => row.kind === "database-backups")).toHaveLength(0);
});
